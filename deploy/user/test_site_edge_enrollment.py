"""Read-only qualification for first standalone edge enrollment after upgrade."""
from contextlib import ExitStack, contextmanager, redirect_stderr
import hashlib
import copy
import importlib.util
import io
import json
import os
import subprocess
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
CONFIG = dict(public_host='hc.example', https_port=8443,
              compose_project_dir=str(Path(__file__).resolve().parents[2]))
ASSETS = ('deploy/site-edge/maintenance_contract.py', 'deploy/site-edge/maintenance.html',
          'deploy/site-edge/maintenance.json', 'deploy/site-edge/maintenance-admin.html')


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

    def test_containerd_platform_id_requires_exact_signed_manifest_and_container_descriptor(self):
        lock=release_lock()
        descriptor={'digest':IMAGE,'mediaType':'application/vnd.oci.image.manifest.v1+json','size':1807,
                    'platform':{'os':'linux','architecture':'amd64'}}
        image={'Id':IMAGE,'RepoDigests':[REF],'Descriptor':{k:v for k,v in descriptor.items() if k!='platform'},
               'Os':'linux','Architecture':'amd64'}
        container={'Id':CONTAINER,'Image':IMAGE,'Config':{'Image':REF},'ImageManifestDescriptor':descriptor}
        self.assertEqual(worker.verify_site_edge_ingress_image_identity(lock,REF,IMAGE,container,image),descriptor)
        self.assertEqual(worker.site_edge_signed_ingress(lock,REF,IMAGE,manifest_descriptor=descriptor),
                         {p:'f'*64 for p in ASSETS})
        with self.assertRaises(worker.Refusal):worker.site_edge_signed_ingress(lock,REF,IMAGE)
        for changed in ({**descriptor,'digest':'sha256:'+'1'*64},
                        {**descriptor,'mediaType':'application/vnd.oci.image.index.v1+json'},
                        {**descriptor,'platform':{'os':'linux','architecture':'arm64'}},
                        {**descriptor,'size':0}):
            with self.assertRaises(worker.Refusal):worker.site_edge_signed_ingress(lock,REF,IMAGE,manifest_descriptor=changed)
        for changed in ({**image,'Descriptor':None},{**image,'RepoDigests':['ghcr.io/other/ingress@'+IMAGE]},
                        {**image,'Descriptor':{**image['Descriptor'],'size':999}},
                        {**image,'Id':'sha256:'+'1'*64},{**image,'Architecture':'arm64'}):
            with self.assertRaises(worker.Refusal):worker.verify_site_edge_ingress_image_identity(lock,REF,IMAGE,container,changed)
        for changed in ({**container,'Config':{'Image':'ghcr.io/other/ingress@'+IMAGE}},
                        {**container,'ImageManifestDescriptor':None},
                        {**container,'ImageManifestDescriptor':{**descriptor,'size':999}},
                        {**container,'Image':'sha256:'+'1'*64}):
            with self.assertRaises(worker.Refusal):worker.verify_site_edge_ingress_image_identity(lock,REF,IMAGE,changed,image)
        with self.assertRaises(worker.Refusal):worker.site_edge_signed_ingress(lock,'ghcr.io/other/ingress@'+IMAGE,IMAGE,manifest_descriptor=descriptor)

    def test_exact_native_test_manifest_id_and_signed_config_differ_but_are_both_anchored(self):
        platform='sha256:a293144287ad2034ed93a5e0b81f68ff2c6aae913a72dffd5516164db63909c2'
        configuration='sha256:f3d1edf532955afec350ee54607b73577ca08e4e4a7b531fd34c1cd13429b56e'
        reference=worker.SITE_EDGE_INGRESS_REPOSITORY+'@'+platform
        desc={'digest':platform,'mediaType':'application/vnd.oci.image.manifest.v1+json','size':1807,
              'platform':{'os':'linux','architecture':'amd64'}}
        lock={'format':'homecloud-test-bundle-v1','source_files':{p:'f'*64 for p in ASSETS},
              'runtime':{'ingress':{'reference':reference,'platform_digest':platform,'config_digest':configuration}}}
        local={'Id':platform,'RepoDigests':[reference],'Descriptor':{k:v for k,v in desc.items() if k!='platform'},
               'Os':'linux','Architecture':'amd64'}
        actual={'Image':platform,'Config':{'Image':reference},'ImageManifestDescriptor':desc}
        self.assertEqual(worker.verify_site_edge_ingress_image_identity(lock,reference,platform,actual,local),desc)
        classic={**local,'Id':configuration,'Descriptor':None}
        classic_container={**actual,'Image':configuration,'ImageManifestDescriptor':None}
        self.assertIsNone(worker.verify_site_edge_ingress_image_identity(lock,reference,configuration,classic_container,classic))
        with self.assertRaises(worker.Refusal):worker.verify_site_edge_ingress_image_identity(lock,reference,configuration,{**classic_container,'ImageManifestDescriptor':{**desc,'digest':'sha256:'+'1'*64}},classic)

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
        root = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        config_path = root / 'update-worker.json'
        self.stack.enter_context(mock.patch.object(worker, 'CONFIG_PATH', config_path))
        # Only the temporary fixture's external /tmp ancestor is not a trusted
        # /etc ancestor. All capsule directories/files use real validators.
        self.stack.enter_context(mock.patch.object(worker, 'verify_deployment_parents'))
        self.stack.enter_context(mock.patch.object(worker, 'ROOT_UID', __import__('os').getuid()))
        self.stack.enter_context(mock.patch.object(worker, 'ROOT_GID', __import__('os').getgid()))
        self.stack.enter_context(mock.patch.object(worker, 'GID',os.getgid()))
        self.stack.enter_context(mock.patch.object(worker, 'BACKEND_UID',os.getuid()))
        os.chown(worker.BASE_DIR/'inbox',os.getuid(),os.getgid());(worker.BASE_DIR/'inbox').chmod(0o770)
        source = Path(__file__).resolve().parents[2]
        assets = {name:(source/name).read_bytes() for name in ASSETS}
        self.lock['source_files'] = {name:hashlib.sha256(payload).hexdigest() for name,payload in assets.items()}
        # The temporary installed source fixture has the same exact legacy
        # bytes, but installer-like ownership/modes independent of a Docker
        # bind/tar preserving the source worktree's desktop UID.
        installed_root=root/'signed-app'
        self.config={**CONFIG,'compose_project_dir':str(installed_root)}
        for name in ('deploy/ingress/default.conf.template','deploy/ingress/upgrade.conf'):
            payload=(source/name).read_bytes()
            destination=installed_root/name
            destination.parent.mkdir(parents=True,exist_ok=True)
            destination.write_bytes(payload);destination.chmod(0o644)
            self.lock['source_files'][name]=hashlib.sha256(payload).hexdigest()
        proof = self.call()
        return root, assets, proof

    def test_atomic_capsule_materialization_is_idempotent_and_exact(self):
        root, assets, proof = self.setup_materialization()
        destination = worker.materialize_site_edge_capsule(self.config, object(), (3,4), proof)
        self.assertEqual(destination, root/'site-edge'/'capsules'/MANIFEST)
        self.assertEqual({p.name:p.read_bytes() for p in destination.iterdir()},
                         {Path(name).name:payload for name,payload in assets.items()})
        inode = destination.stat().st_ino
        self.assertEqual(worker.materialize_site_edge_capsule(self.config, object(), (3,4), proof), destination)
        self.assertEqual(destination.stat().st_ino, inode)
        # A corrupt already-published generation must not be overwritten.
        file = destination/'maintenance.html'; file.write_bytes(b'changed')
        with self.assertRaises(worker.Refusal):
            worker.materialize_site_edge_capsule(self.config, object(), (3,4), proof)
        self.assertEqual(file.read_bytes(), b'changed')

    def test_no_capsule_on_stale_authority_or_failed_stage_write(self):
        root, _, proof = self.setup_materialization()
        with self.assertRaises(worker.Refusal):
            worker.materialize_site_edge_capsule(self.config, object(), (3,4), {**proof,'manifest_sha256':'5'*64})
        self.assertFalse((root/'site-edge').exists())
        original = worker.write_private_file
        def fail_second(path, payload, *args, **kwargs):
            if path.name == 'maintenance.html': raise OSError('fixture stage interrupted')
            return original(path, payload, *args, **kwargs)
        with mock.patch.object(worker, 'write_private_file', side_effect=fail_second), self.assertRaises(OSError):
            worker.materialize_site_edge_capsule(self.config, object(), (3,4), proof)
        directory = root/'site-edge'/'capsules'
        self.assertFalse((directory/MANIFEST).exists())
        self.assertFalse(list(directory.iterdir()))
        self.assertTrue(worker.materialize_site_edge_capsule(self.config, object(), (3,4), proof).is_dir())

    def test_immutable_profile_derived_from_exact_signed_capsule_and_legacy_template(self):
        root,_,proof=self.setup_materialization()
        profile,receipt=worker.materialize_site_edge_profile(self.config,object(),(3,4),proof)
        self.assertEqual(profile,root/'site-edge'/'profiles'/(MANIFEST+'-'+CONTAINER))
        self.assertEqual(receipt['manifest_sha256'],MANIFEST)
        self.assertEqual(receipt['enrollment'],proof)
        files=receipt['files']
        self.assertEqual(set(files),{'outer-main.conf','outer.conf','inner.conf.template','maps.conf','upgrade.conf',
                                     'startup.sh','control.sh','inner-overlay.yml'})
        for name,digest in files.items():
            self.assertEqual(hashlib.sha256((profile/name).read_bytes()).hexdigest(),digest)
        outer=(profile/'outer.conf').read_text(); inner=(profile/'inner.conf.template').read_text()
        self.assertIn('server_name hc.example',outer)
        self.assertNotIn('${PUBLIC_HOST}',outer)
        self.assertIn('server_name ${PUBLIC_HOST}',inner)
        overlay=(profile/'inner-overlay.yml').read_text()
        self.assertIn('ports: !reset []',overlay)
        self.assertIn(str(profile/'inner.conf.template'),overlay)
        self.assertIn(str(root/'site-edge'/'private-socket'),overlay)
        state=root/'site-edge'/'private-socket'
        self.assertEqual(state.stat().st_mode & 0o777, 0o755)
        self.assertEqual(worker.materialize_site_edge_profile(self.config,object(),(3,4),proof),(profile,receipt))
        old=(profile/'outer.conf');old.write_bytes(b'changed')
        with self.assertRaises(worker.Refusal):
            worker.materialize_site_edge_profile(self.config,object(),(3,4),proof)
        self.assertEqual(old.read_bytes(),b'changed')

    def test_profiles_refuse_tampered_signed_legacy_template_before_publication(self):
        root,_,proof=self.setup_materialization()
        self.lock['source_files']['deploy/ingress/default.conf.template']='0'*64
        with self.assertRaises(worker.Refusal):
            worker.materialize_site_edge_profile(self.config,object(),(3,4),proof)
        self.assertFalse((root/'site-edge'/'profiles'/(MANIFEST+'-'+CONTAINER)).exists())

    @unittest.skipUnless(os.environ.get('HOMECLOUD_SITE_EDGE_COMPOSE_FIXTURE')=='1',
                         'explicit read-only Compose render fixture required')
    def test_real_compose_overlay_removes_only_public_ports_and_replaces_exact_target(self):
        root,_,proof=self.setup_materialization()
        profile,_=worker.materialize_site_edge_profile(self.config,object(),(3,4),proof)
        base=root/'fixture.yml'
        base.write_text("""services:
  ingress:
    image: nginx:alpine
    ports:
      - "127.0.0.1:8080:80"
      - "127.0.0.1:8443:443"
    volumes:
      - /legacy/template:/etc/nginx/templates/default.conf.template:ro
      - /legacy/tls:/etc/nginx/tls:ro
    networks: [app]
  backend:
    image: fixture/backend
    networks: [app]
networks:
  app: {driver: bridge}
""")
        def render(*paths):
            args=['docker','compose','--project-directory',str(root)]
            for path in paths: args+=['-f',str(path)]
            return json.loads(subprocess.check_output([*args,'config','--format','json'],timeout=20))['services']
        original=render(base);enrolled=render(base,profile/'inner-overlay.yml')
        self.assertEqual(enrolled['backend'],original['backend'])
        self.assertEqual(set(enrolled),set(original))
        self.assertFalse(enrolled['ingress'].get('ports'))
        legacy=original['ingress']; candidate=enrolled['ingress']
        self.assertEqual({k:v for k,v in legacy.items() if k not in ('ports','volumes')},
                         {k:v for k,v in candidate.items() if k not in ('ports','volumes')})
        volumes={v['target']:v for v in candidate['volumes']}
        self.assertEqual(volumes['/etc/nginx/templates/default.conf.template']['source'],str(profile/'inner.conf.template'))
        self.assertTrue(volumes['/etc/nginx/templates/default.conf.template']['read_only'])
        self.assertEqual(volumes['/etc/nginx/tls']['source'],'/legacy/tls')
        self.assertEqual(volumes['/run/homecloud-site-private']['source'],str(root/'site-edge'/'private-socket'))
        # Parse the actual stock signed Compose trio with dummy generated
        # runtime values too; no Docker daemon operations or real credentials.
        repo=Path(__file__).resolve().parents[2]
        fixture=runpy.run_path(str(repo/'deploy/user/test_generate.py'))
        answers=fixture['answers'](project_name='hc-prod',public_host='hc.example',
                                    public_bind_ip=VALUES['PUBLIC_BIND_IP'],http_port=8080,https_port=8443)
        plan=fixture['generate'].build(answers)
        env=root/'fixture.env';env.write_text(plan['files']['/etc/homecloud/runtime.env']['content'])
        compose_paths=[repo/name for name in worker.RELEASE_COMPOSE_FILES]
        def production(*extra):
            args=['docker','compose','--project-directory',str(repo),'--env-file',str(env)]
            for path in [*compose_paths,*extra]: args+=['-f',str(path)]
            return json.loads(subprocess.check_output([*args,'config','--format','json'],timeout=20))
        before=production();after=production(profile/'inner-overlay.yml')
        self.assertEqual({k:v for k,v in before.items() if k!='services'},
                         {k:v for k,v in after.items() if k!='services'})
        self.assertEqual({k:v for k,v in before['services'].items() if k!='ingress'},
                         {k:v for k,v in after['services'].items() if k!='ingress'})
        old_ingress=before['services']['ingress'];new_ingress=after['services']['ingress']
        self.assertFalse(new_ingress.get('ports'))
        self.assertEqual({k:v for k,v in old_ingress.items() if k not in ('ports','volumes')},
                         {k:v for k,v in new_ingress.items() if k not in ('ports','volumes')})
        old_mounts={v['target']:v for v in old_ingress['volumes']}
        new_mounts={v['target']:v for v in new_ingress['volumes']}
        self.assertEqual(set(new_mounts)-set(old_mounts),{'/run/homecloud-site-private'})
        self.assertEqual({k:v for k,v in old_mounts.items() if k!='/etc/nginx/templates/default.conf.template'},
                         {k:v for k,v in new_mounts.items() if k not in ('/etc/nginx/templates/default.conf.template','/run/homecloud-site-private')})

    def test_durable_intent_is_published_while_exact_drain_lease_is_held(self):
        root, _, proof = self.setup_materialization()
        (root/'maintenance').mkdir(mode=0o711)
        events = []
        marker = root/'maintenance'/'site-edge.pending.json'
        self.stack.enter_context(mock.patch.object(worker, 'read_upload_lifecycle_contract', return_value={'mode':'on'}))
        self.stack.enter_context(mock.patch.object(worker, 'bind_ssd_drain_session', return_value=('factory','runtime')))
        @contextmanager
        def drain(factory, runtime):
            self.assertEqual((factory,runtime),('factory','runtime'))
            events.append('lease')
            def confirm(): events.append('idle')
            try:
                yield confirm
            finally:
                # At lease release the new backend marker must be durable.
                self.assertTrue(marker.exists())
                events.append('release')
        self.stack.enter_context(mock.patch.object(worker, 'ssd_update_drain', side_effect=drain))
        write = worker.write_private_file
        def observe(path, payload, *args, **kwargs):
            if path == marker: events.append('publish')
            return write(path,payload,*args,**kwargs)
        self.stack.enter_context(mock.patch.object(worker, 'write_private_file', side_effect=observe))
        receipt = worker.begin_site_edge_enrollment_intent(self.config, object(), (3,4), proof)
        self.assertEqual(events, ['lease','idle','publish','idle','release'])
        self.assertEqual(receipt['phase'],'ADMISSION_CLOSED')
        self.assertEqual(receipt['enrollment'],proof)
        self.assertEqual(worker.read_site_edge_enrollment_intent(),receipt)
        self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
        with self.assertRaises(worker.Refusal):
            worker.begin_site_edge_enrollment_intent(self.config, object(), (3,4), proof)
        self.assertEqual(worker.read_site_edge_enrollment_intent(),receipt)

    def test_drain_refusal_does_not_publish_but_postpublication_failure_retains_fence(self):
        root, _, proof = self.setup_materialization()
        (root/'maintenance').mkdir(mode=0o711)
        marker = root/'maintenance'/'site-edge.pending.json'
        self.stack.enter_context(mock.patch.object(worker, 'read_upload_lifecycle_contract', return_value={'mode':'off'}))
        binder = self.stack.enter_context(mock.patch.object(worker, 'bind_ssd_drain_session', return_value=('factory','runtime')))
        @contextmanager
        def busy(*_args):
            raise worker.SSDUpdateDrainBusy('busy')
            yield  # pragma: no cover
        with mock.patch.object(worker, 'ssd_update_drain', side_effect=busy), self.assertRaises(worker.SSDUpdateDrainBusy):
            worker.begin_site_edge_enrollment_intent(self.config, object(), (3,4), proof)
        self.assertFalse(marker.exists())
        self.assertTrue(binder.call_args.kwargs['site_edge'])
        @contextmanager
        def interrupted(*_args):
            confirm=mock.Mock(side_effect=[None,worker.Refusal('lost exact drain evidence')])
            yield confirm
        with mock.patch.object(worker, 'ssd_update_drain', side_effect=interrupted), self.assertRaises(worker.Refusal):
            worker.begin_site_edge_enrollment_intent(self.config, object(), (3,4), proof)
        self.assertTrue(marker.exists())
        self.assertEqual(worker.read_site_edge_enrollment_intent()['phase'],'ADMISSION_CLOSED')

    def test_foreign_worker_operations_block_on_even_broken_edge_marker(self):
        root = None
        if root is None:
            self.stack=ExitStack();self.addCleanup(self.stack.close)
            root=Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        state=root/'maintenance';state.mkdir();state.chmod(0o711)
        self.stack.enter_context(mock.patch.object(worker,'CONFIG_PATH',root/'update-worker.json'))
        self.stack.enter_context(mock.patch.object(worker,'ROOT_UID',__import__('os').getuid()))
        self.stack.enter_context(mock.patch.object(worker,'ROOT_GID',__import__('os').getgid()))
        self.stack.enter_context(mock.patch.object(worker,'verify_deployment_parents'))
        worker.assert_no_foreign_operation()
        marker=state/'site-edge.pending.json';marker.symlink_to(state/'absent')
        with self.assertRaises(worker.Refusal): worker.assert_no_foreign_operation()

    def setup_intent(self):
        root,_,proof=self.setup_materialization();(root/'maintenance').mkdir(mode=0o711)
        self.stack.enter_context(mock.patch.object(worker,'read_upload_lifecycle_contract',return_value={'mode':'on'}))
        self.stack.enter_context(mock.patch.object(worker,'bind_ssd_drain_session',return_value=('factory','runtime')))
        @contextmanager
        def drained(*_args): yield lambda:None
        with mock.patch.object(worker,'ssd_update_drain',side_effect=drained):
            intent=worker.begin_site_edge_enrollment_intent(self.config,object(),(3,4),proof)
        return root,intent

    def test_nfs_and_site_edge_recovery_fences_cannot_bypass_each_other(self):
        real_guard=worker.assert_no_foreign_operation
        root,intent=self.setup_intent()
        self.stack.enter_context(mock.patch.object(worker,'assert_no_foreign_operation',real_guard))
        worker.assert_no_foreign_operation(site_edge_receipt=intent)
        nfs=root/worker.EXTERNAL_NFS_ACTIVATION_NAME
        nfs.symlink_to(root/'absent')
        with self.assertRaises(worker.Refusal):
            worker.assert_no_foreign_operation(site_edge_receipt=intent)
        with self.assertRaises(worker.Refusal):
            worker.assert_no_foreign_operation(allow_nfs_activation=True)
        with self.assertRaises(worker.Refusal):
            worker.assert_no_foreign_operation(allow_nfs_activation=True,site_edge_receipt=intent)
        (root/'maintenance'/'site-edge.pending.json').unlink()
        worker.assert_no_foreign_operation(allow_nfs_activation=True)
        with self.assertRaises(worker.Refusal):
            worker.assert_no_foreign_operation()

    def advance(self,intent,phase,**identities):
        return worker.advance_site_edge_enrollment_intent((3,4),intent,phase,**identities)

    def test_journal_phases_advance_only_in_order_and_bind_observed_container_ids(self):
        _,intent=self.setup_intent()
        with self.assertRaises(worker.Refusal): self.advance(intent,'LEGACY_STOPPED')
        unchanged=worker.read_site_edge_enrollment_intent()
        self.assertEqual(unchanged,intent)
        create_intent=self.advance(intent,'EDGE_CREATE_INTENT')
        with self.assertRaises(worker.Refusal): self.advance(intent,'EDGE_CREATE_INTENT') # stale receipt
        with self.assertRaises(worker.Refusal): self.advance(create_intent,'EDGE_CREATED')
        edge=self.advance(create_intent,'EDGE_CREATED',edge_container='2'*64)
        stopped_intent=self.advance(edge,'LEGACY_STOP_INTENT')
        stopped=self.advance(stopped_intent,'LEGACY_STOPPED')
        started=self.advance(stopped,'EDGE_START_INTENT')
        with self.assertRaises(worker.Refusal): self.advance(started,'EDGE_CLOSED',edge_container='3'*64)
        closed=self.advance(started,'EDGE_CLOSED')
        private_intent=self.advance(closed,'PRIVATE_START_INTENT')
        ready=self.advance(private_intent,'PRIVATE_READY',private_ingress='4'*64)
        self.assertEqual(ready['edge_container'],'2'*64)
        self.assertEqual(ready['private_ingress'],'4'*64)
        self.assertEqual(ready['enrollment'],intent['enrollment'])
        self.assertEqual(ready['profile_sha256'],intent['profile_sha256'])
        with self.assertRaises(worker.Refusal): self.advance(ready,'ACTIVE') # cannot claim activation yet

    def test_rollback_cannot_clear_durable_intent_until_exact_legacy_200_and_no_owned_edge(self):
        root,intent=self.setup_intent()
        state=self.advance(intent,'EDGE_CREATE_INTENT')
        state=self.advance(state,'ROLLBACK_INTENT')
        with self.assertRaises(worker.Refusal): self.advance(state,'LEGACY_RESTORED',restored_ingress=CONTAINER)
        state=self.advance(state,'EDGE_RELEASED')
        state=self.advance(state,'LEGACY_RESTORE_INTENT')
        restored=self.advance(state,'LEGACY_RESTORED',restored_ingress=CONTAINER)
        marker=root/'maintenance'/'site-edge.pending.json'
        self.assertTrue(marker.exists())
        def observe(_config,_deps,args,**_kwargs):
            if 'ps' in args: return '2'*64
            return json.dumps(BINDINGS)
        self.mocks['check_output'].side_effect=observe
        with self.assertRaises(worker.Refusal):
            worker.retire_site_edge_rollback(self.config,object(),(3,4),restored)
        self.assertTrue(marker.exists())
        def absent(_config,_deps,args,**_kwargs):
            return '' if 'ps' in args else json.dumps(BINDINGS)
        self.mocks['check_output'].side_effect=absent
        self.mocks['smoke_https'].side_effect=worker.Refusal('legacy does not return 200')
        with self.assertRaises(worker.Refusal): worker.retire_site_edge_rollback(self.config,object(),(3,4),restored)
        self.assertTrue(marker.exists())
        self.mocks['smoke_https'].side_effect=None
        outcome=worker.retire_site_edge_rollback(self.config,object(),(3,4),restored)
        self.assertFalse(marker.exists())
        terminal=root/'site-edge'/'attempts'/(restored['operation']+'.json')
        self.assertEqual(json.loads(terminal.read_text()),outcome)
        self.assertEqual(outcome['outcome'],'ROLLED_BACK')
        self.assertEqual(outcome['intent'],restored)

    def fake_handoff(self):
        operations=mock.Mock()
        for name,value in [('prove_prepared',True),('stop_legacy',True),('create_edge','2'*64),
                           ('start_closed_edge',True),('start_private_ingress','4'*64),
                           ('remove_owned_edge',True),('restore_legacy',CONTAINER),
                           ('owned_edge_if_present',None),('private_if_present',None)]:
            setattr(operations,name,mock.Mock(return_value=value))
        def observe(_config,_deps,args,**_kwargs):
            return '' if 'ps' in args else json.dumps(BINDINGS)
        self.mocks['check_output'].side_effect=observe
        return operations

    def drive(self,operations,**kwargs):
        return worker.drive_site_edge_enrollment(self.config,object(),(3,4),operations,**kwargs)

    def test_driver_has_durable_intent_before_each_side_effect_and_no_implicit_open(self):
        root,intent=self.setup_intent();ops=self.fake_handoff();observed=[]
        for name,phase,value in (('prove_prepared','ADMISSION_CLOSED',True),
            ('stop_legacy','LEGACY_STOP_INTENT',True),('create_edge','EDGE_CREATE_INTENT','2'*64),
            ('start_closed_edge','EDGE_START_INTENT',True),('start_private_ingress','PRIVATE_START_INTENT','4'*64)):
            def side_effect(receipt,name=name,phase=phase,value=value):
                self.assertEqual(worker.read_site_edge_enrollment_intent(),receipt)
                self.assertEqual(receipt['phase'],phase)
                observed.append(name);return value
            getattr(ops,name).side_effect=side_effect
        ready=self.drive(ops)
        self.assertEqual(ready['phase'],'PRIVATE_READY')
        self.assertEqual(observed,['prove_prepared','create_edge','stop_legacy','start_closed_edge','start_private_ingress'])
        self.assertTrue((root/'maintenance'/'site-edge.pending.json').exists())
        ops.remove_owned_edge.assert_not_called()
        outcome=self.drive(ops,rollback=True)
        self.assertEqual(outcome['outcome'],'ROLLED_BACK')
        self.assertFalse((root/'maintenance'/'site-edge.pending.json').exists())

    def test_crash_after_legacy_stop_resumes_exact_intent_without_false_progress(self):
        root,_=self.setup_intent();ops=self.fake_handoff();stopped=[]
        class FixtureCrash(BaseException): pass
        def interrupted(receipt):
            self.assertEqual(receipt['phase'],'LEGACY_STOP_INTENT');stopped.append(True)
            if len(stopped)==1: raise FixtureCrash()
            return True
        ops.stop_legacy.side_effect=interrupted
        with self.assertRaises(FixtureCrash): self.drive(ops)
        self.assertEqual(worker.read_site_edge_enrollment_intent()['phase'],'LEGACY_STOP_INTENT')
        self.assertTrue((root/'maintenance'/'site-edge.pending.json').exists())
        ready=self.drive(ops);self.assertEqual(ready['phase'],'PRIVATE_READY')
        self.assertEqual(len(stopped),2)

    def test_create_uncertain_reply_records_exact_discovered_edge_before_rollback(self):
        root,_=self.setup_intent();ops=self.fake_handoff()
        ops.create_edge.side_effect=worker.Refusal('fixture create reply lost')
        ops.owned_edge_if_present.return_value='2'*64
        def remove(receipt):
            self.assertEqual(receipt['phase'],'ROLLBACK_INTENT')
            self.assertEqual(receipt['edge_container'],'2'*64)
            self.assertEqual(worker.read_site_edge_enrollment_intent(),receipt)
            return True
        ops.remove_owned_edge.side_effect=remove
        outcome=self.drive(ops)
        self.assertEqual(outcome['outcome'],'ROLLED_BACK')
        self.assertFalse((root/'maintenance'/'site-edge.pending.json').exists())
        ops.stop_legacy.assert_not_called()
        ops.start_closed_edge.assert_not_called()
        ops.start_private_ingress.assert_not_called()

    def test_ambiguous_edge_ownership_never_calls_removal_or_releases_fence(self):
        root,_=self.setup_intent();ops=self.fake_handoff()
        ops.create_edge.side_effect=worker.Refusal('fixture create reply lost')
        ops.owned_edge_if_present.side_effect=worker.Refusal('unowned reserved container')
        with self.assertRaises(worker.Refusal): self.drive(ops)
        self.assertEqual(worker.read_site_edge_enrollment_intent()['phase'],'EDGE_CREATE_INTENT')
        self.assertTrue((root/'maintenance'/'site-edge.pending.json').exists())
        ops.remove_owned_edge.assert_not_called();ops.restore_legacy.assert_not_called()

    def test_legacy_recreate_lost_reply_replay_accepts_only_exact_legacy_owner(self):
        _,intent=self.setup_intent();intent=self.advance(intent,'ROLLBACK_INTENT')
        intent=self.advance(intent,'EDGE_RELEASED');intent=self.advance(intent,'LEGACY_RESTORE_INTENT')
        handler=worker.SignedSiteEdgeHandoff(self.config,object(),(3,4))
        restored='6'*64
        context=handler.context(intent)
        actual={'Config':{'Labels':{'com.docker.compose.config-hash':intent['enrollment']['legacy_ingress']['config_hash']}},
                'State':{'Running':True}}
        with mock.patch.object(handler,'outer_if_present',return_value=None),mock.patch.object(handler,'legacy_command',return_value=['docker','compose']),mock.patch.object(handler,'ingress_id',return_value=restored),mock.patch.object(handler,'inspect',return_value=actual),mock.patch.object(handler,'legacy_observation') as verify,mock.patch.object(handler,'wait_healthy'),mock.patch.object(handler,'output') as execute,mock.patch.object(handler,'private_command') as private:
            self.assertEqual(handler.restore_legacy(intent),restored)
            self.assertTrue(all(call.args[2]==restored for call in verify.call_args_list))
            execute.assert_not_called();private.assert_not_called()
            verify.side_effect=worker.Refusal('not exact owner')
            with self.assertRaises(worker.Refusal):handler.restore_legacy(intent)
            execute.assert_not_called()

    def test_profile_at_handoff_is_rederived_from_exact_signed_source(self):
        root,intent=self.setup_intent()
        context=worker.load_site_edge_handoff_profile(self.config,object(),(3,4),intent)
        self.assertEqual(context['profile'],root/'site-edge'/'profiles'/(MANIFEST+'-'+CONTAINER))
        self.assertEqual(context['capsule'],root/'site-edge'/'capsules'/MANIFEST)
        self.assertEqual(context['runtime'],VALUES)
        (context['profile']/'inner-overlay.yml').write_bytes(b'changed')
        with self.assertRaises(worker.Refusal):
            worker.load_site_edge_handoff_profile(self.config,object(),(3,4),intent)

    def active_fixture(self):
        root,intent=self.setup_intent()
        for phase in ('EDGE_CREATE_INTENT','EDGE_CREATED','LEGACY_STOP_INTENT','LEGACY_STOPPED',
                      'EDGE_START_INTENT','EDGE_CLOSED','PRIVATE_START_INTENT','PRIVATE_READY'):
            ids={'edge_container':'2'*64} if phase=='EDGE_CREATED' else {'private_ingress':'4'*64} if phase=='PRIVATE_READY' else {}
            intent=self.advance(intent,phase,**ids)
        context=worker.load_site_edge_handoff_profile(self.config,object(),(3,4),intent)
        tls=root/'fixture-tls';tls.mkdir();acme=root/'fixture-acme';acme.mkdir()
        runtime={**VALUES,'COMPOSE_PROJECT_NAME':'hc-prod','TLS_CERT_DIR':str(tls),'ACME_WEBROOT_DIR':str(acme)}
        self.mocks['read_runtime_values'].return_value=runtime
        evidence=Path(self.config['compose_project_dir'])/worker.RELEASE_EVIDENCE_DIR
        evidence.mkdir(mode=0o700)
        signature=evidence/'release-lock.json.sig';signature.write_bytes(b'fixture-signed');signature.chmod(0o600)
        self.stack.enter_context(mock.patch.object(worker,'verify_retained_site_edge_lock',return_value=self.lock))
        operations=mock.Mock();operations.verify_private_ready.return_value=True
        return root,intent,operations

    def test_active_receipt_durable_before_intent_retirement_and_idempotent(self):
        root,intent,ops=self.active_fixture()
        pending=worker.site_edge_pending_path();active=worker.site_edge_active_path()
        original=worker.fsync_dir
        def fail_after_publish(directory):
            if directory==active.parent and active.exists() and pending.exists():
                raise OSError('fixture crash after active replace')
            return original(directory)
        with mock.patch.object(worker,'fsync_dir',side_effect=fail_after_publish),self.assertRaises(OSError):
            worker.publish_site_edge_active(self.config,object(),(3,4),intent,ops)
        self.assertTrue(active.exists());self.assertTrue(pending.exists())
        # Resume is exact and observes private readiness again before clearing.
        published=worker.publish_site_edge_active(self.config,object(),(3,4),intent,ops)
        self.assertEqual(published['intent'],intent);self.assertEqual(published['format'],'homecloud-site-edge-active-v1')
        self.assertFalse(pending.exists())
        self.assertGreaterEqual(ops.verify_private_ready.call_count,2)
        self.assertEqual(worker.read_site_edge_active_receipt(),published)

    def test_active_profile_verifies_retained_lock_and_current_compatible_generation(self):
        root,intent,ops=self.active_fixture()
        worker.publish_site_edge_active(self.config,object(),(3,4),intent,ops)
        context=worker.qualified_active_site_edge(self.config,deps=object())
        self.assertEqual(context['profile'],worker.site_edge_profile_path(intent['enrollment']))
        self.assertEqual(context['intent'],intent)
        # A newer signed inner may have a different image, but the live outer
        # uses its own original retained authority and exact shared protocol.
        candidate=copy.deepcopy(self.lock);candidate['manifest_sha256']='7'*64
        candidate['production_qualification']['runtime']['ingress']['platform_digest']='sha256:'+'1'*64
        self.mocks['verify_local_deployment'].return_value=(candidate,b'candidate signed bytes')
        self.assertEqual(worker.qualified_active_site_edge(self.config,deps=object())['installed'],candidate)
        candidate['source_files']=dict(candidate['source_files']);candidate['source_files'][ASSETS[0]]='8'*64
        with self.assertRaises(worker.Refusal):worker.qualified_active_site_edge(self.config,deps=object())
        self.mocks['verify_local_deployment'].return_value=(self.lock,b'original signed bytes')
        (context['profile']/'inner-overlay.yml').write_bytes(b'tampered')
        with self.assertRaises(worker.Refusal):worker.qualified_active_site_edge(self.config,deps=object())

    def test_active_compose_is_same_qualified_overlay_for_live_and_staged_app(self):
        root,intent,ops=self.active_fixture()
        worker.publish_site_edge_active(self.config,object(),(3,4),intent,ops)
        context=worker.qualified_active_site_edge(self.config,deps=object())
        base=['docker','compose','-f','legacy.yml']
        with mock.patch.object(worker,'base_compose_command',side_effect=lambda *a,**kw:list(base)):
            self.assertEqual(worker.qualified_compose_command(self.config,None,'config'),base+['-f',context['path'],'config'])
            self.assertEqual(worker.qualified_compose_command(self.config,None,'config',include_site_edge=False),base+['config'])
            # Exact order: signed base, SSD, external, then edge.
            binding={'ssd':{'mode':'on'},'path':str(root/'external-libraries.compose.json')}
            self.assertEqual(worker.qualified_compose_command(self.config,binding,'ps'),base+['-f',binding['path'],'-f',context['path'],'ps'])
        self.assertEqual(worker.site_edge_expected_compose_labels(['legacy.yml',context['path']],context,'ingress'),('legacy.yml,'+context['path'],))
        self.assertEqual(worker.site_edge_expected_compose_labels(['legacy.yml',context['path']],context,'db'),('legacy.yml,'+context['path'],'legacy.yml'))

    def test_active_host_gate_closes_exact_outer_and_opens_only_proved_generation(self):
        root,intent,ops=self.active_fixture();worker.publish_site_edge_active(self.config,object(),(3,4),intent,ops)
        context=worker.qualified_active_site_edge(self.config,deps=object())
        self.stack.enter_context(mock.patch.object(worker,'qualified_active_site_edge',return_value=context))
        handler=mock.Mock();handler.outer_if_present.return_value={'Id':intent['edge_container'],'State':{'Running':True}}
        # The boot nonce is stable through verification. Public smoke is 200
        # only after the actual script command; private probe stays distinct.
        start='3'*32;ready=start+' '+MANIFEST
        opened=False
        def gate_command(*args,**kw):
            nonlocal opened
            if args[-1]=='/run/homecloud-site-edge/START':return start
            if args[-1]=='/run/homecloud-site-edge/READY':return ready if opened else ''
            if 'open' in args:opened=True
            return ''
        handler.docker.side_effect=gate_command
        deps=mock.Mock();deps.smoke_get.return_value=200
        self.mocks['qualify_upload_runtime'].return_value={**self.runtime_proof,'containers':{'ingress':{'container_id':intent['private_ingress']}}}
        with mock.patch.object(worker,'SignedSiteEdgeHandoff',return_value=handler),mock.patch.object(worker,'site_edge_private_probe') as private:
            self.assertTrue(worker.close_active_site_edge(self.config,deps,lock_fds=(3,4)))
            handler.close_outer_and_probe.assert_called_once()
            self.assertTrue(worker.open_active_site_edge(self.config,deps,(3,4)))
            handler.docker.assert_any_call('exec',intent['edge_container'],'/bin/sh','/edge-control.sh','open',start,MANIFEST)
            private.assert_called();self.mocks['verify_ssd_rollback_locks'].assert_called()
            marker=worker.site_edge_pending_path();marker.symlink_to(root/'absent')
            self.mocks['assert_no_foreign_operation'].side_effect=worker.Refusal('fixture host cause')
            with self.assertRaises(worker.Refusal):worker.open_active_site_edge(self.config,deps,(3,4))
            self.assertEqual(len([c for c in handler.docker.call_args_list if 'open' in c.args]),1)

    def test_active_smoke_checks_private_application_not_public_maintenance_503(self):
        _,intent,ops=self.active_fixture();worker.publish_site_edge_active(self.config,object(),(3,4),intent,ops)
        context=worker.qualified_active_site_edge(self.config,deps=object())
        handler=mock.Mock();handler.outer_if_present.return_value={'Id':intent['edge_container'],'State':{'Running':True}}
        deps=mock.Mock();deps.smoke_get.return_value=503
        # Setup_qualification stubs smoke_https itself; call the saved real function.
        actual=self.original_smoke_https
        with mock.patch.object(worker,'qualified_active_site_edge',return_value=context),mock.patch.object(worker,'SignedSiteEdgeHandoff',return_value=handler),mock.patch.object(worker,'site_edge_private_probe') as private:
            actual(self.config,deps)
            private.assert_called_once_with(context['private'],self.config['public_host'])
            deps.smoke_get.assert_not_called()
            private.side_effect=worker.Refusal('private app down')
            with self.assertRaises(worker.Refusal):actual(self.config,deps)

    def test_archive_dispatches_owned_pending_edge_before_normal_foreign_fence(self):
        _,intent=self.setup_intent();deps=object()
        with mock.patch.object(worker,'load_config',return_value=self.config),mock.patch.object(worker,'acquire_operation_locks',return_value=(3,4)),mock.patch.object(worker,'release_operation_locks'),mock.patch.object(worker.os,'geteuid',return_value=0),mock.patch.object(worker,'reconcile_site_edge_after_archive') as reconcile:
            self.mocks['assert_no_foreign_operation'].reset_mock()
            worker.archive(deps)
            reconcile.assert_called_once_with(self.config,deps,(3,4))
            self.mocks['assert_no_foreign_operation'].assert_not_called()

    def test_archive_discovery_survives_read_only_first_enrollment_refusal(self):
        root,_,_=self.setup_materialization();deps=worker.Deps()
        worker.installed_lock_path().write_bytes(b'fixture installed lock')
        self.lock['source_files'].update({p:'a'*64 for p in worker.UPGRADE_PATHS})
        self.mocks['observe_site_edge_ingress_identity'].side_effect=worker.Refusal('fixture signed ingress unavailable')
        upload=self.runtime_proof['upload'];candidate={
            'tag':'test-'+'4'*40,'commit':'4'*40,'manifest_sha256':'5'*64,
            'images':{'backend':{'digest':'sha256:'+'6'*64},'frontend':{'digest':'sha256:'+'7'*64}}}
        entry={'tag':candidate['tag'],'manifestSha256':candidate['manifest_sha256']}
        # Real archive + reconciliation + discovery receipt write, with only
        # external Docker, signed-catalogue and metadata-stage I/O represented
        # by the existing isolated source fixture. No application deployment.
        with mock.patch.multiple(worker,
                load_config=mock.Mock(return_value=self.config),
                signed_ssd_lifecycle_channel=mock.Mock(return_value='test'),
                active_channel=mock.Mock(return_value='test'),
                check_ssd_setup=mock.Mock(return_value=True),
                acquire_operation_locks=mock.Mock(return_value=(3,4)),release_operation_locks=mock.Mock(),
                require_qualified_ssd_update_source=mock.Mock(return_value=upload),
                retry_ssd_retention_cleanup=mock.Mock(),check_deployment_compatibility=mock.Mock(),
                load_signed_module=mock.Mock(return_value={}),check_applied_history=mock.Mock(),
                load_release_catalog=mock.Mock(return_value={'expiresAt':int(deps.now().timestamp())+300}),
                highest_release=mock.Mock(return_value=entry),
                stage_release=mock.Mock(return_value=(candidate,b'fixture',root,self.config,{},[])),
                begin_site_edge_enrollment_intent=mock.Mock(),qualify_staged_images=mock.Mock(),compose=mock.Mock()), \
                mock.patch.object(worker.os,'geteuid',return_value=0),redirect_stderr(io.StringIO()) as warnings:
            worker.main(['archive'],deps=deps)
            self.assertIn('SITE_EDGE_ENROLLMENT_DEFERRED',warnings.getvalue())
            worker.begin_site_edge_enrollment_intent.assert_not_called()
            worker.stage_release.assert_called_once()
            self.assertEqual(worker.stage_release.call_args.kwargs,{'discovery':True,'qualified_ssd_source':upload})
            worker.qualify_staged_images.assert_not_called();worker.compose.assert_not_called()
        receipt=json.loads((worker.BASE_DIR/'status'/'release-candidate.json').read_bytes())
        self.assertEqual(receipt['status'],'available')
        self.assertEqual(receipt['installedManifestSha256'],MANIFEST)
        self.assertEqual(receipt['available']['manifestSha256'],'5'*64)
        self.assertFalse(os.path.lexists(worker.site_edge_pending_path()))
        self.assertFalse(os.path.lexists(worker.site_edge_active_path()))

    def test_read_only_enrollment_deferral_never_masks_new_pending_or_active_authority(self):
        root,_,_=self.setup_materialization();worker.installed_lock_path().write_bytes(b'fixture')
        for path in (worker.site_edge_pending_path(),worker.site_edge_active_path()):
            path.parent.mkdir(exist_ok=True)
            def failed(*args):
                path.symlink_to(root/'absent')  # Broken marker is still authority.
                raise worker.Refusal('fixture ambiguous ownership')
            try:
                with mock.patch.object(worker,'qualify_site_edge_enrollment_after_update',side_effect=failed), \
                        mock.patch.object(worker,'begin_site_edge_enrollment_intent') as begin,redirect_stderr(io.StringIO()) as warnings:
                    with self.assertRaisesRegex(worker.Refusal,'ambiguous ownership'):
                        worker.reconcile_site_edge_after_archive(self.config,object(),(3,4))
                    begin.assert_not_called();self.assertNotIn('SITE_EDGE_ENROLLMENT_DEFERRED',warnings.getvalue())
                self.assertTrue(os.path.lexists(path))
            finally:
                path.unlink()

    def test_enrollment_intent_publication_refusal_remains_fail_closed(self):
        root,_,_=self.setup_materialization();worker.installed_lock_path().write_bytes(b'fixture')
        pending=worker.site_edge_pending_path();pending.parent.mkdir()
        def interrupted(*args):
            pending.symlink_to(root/'absent')
            raise OSError('fixture intent may be durable')
        with mock.patch.object(worker,'begin_site_edge_enrollment_intent',side_effect=interrupted), \
                redirect_stderr(io.StringIO()) as warnings:
            with self.assertRaisesRegex(OSError,'intent may be durable'):
                worker.reconcile_site_edge_after_archive(self.config,object(),(3,4))
            self.assertNotIn('SITE_EDGE_ENROLLMENT_DEFERRED',warnings.getvalue())
        self.assertTrue(os.path.lexists(pending))

    def test_archive_reconciliation_promotes_only_private_ready_and_opens_after_retirement(self):
        _,intent,ops=self.active_fixture()
        with mock.patch.object(worker,'SignedSiteEdgeHandoff',return_value=ops),mock.patch.object(worker,'drive_site_edge_enrollment',return_value=intent) as drive,mock.patch.object(worker,'open_active_site_edge') as open_gate:
            def opened(*args):self.assertFalse(worker.site_edge_pending_path().exists());self.assertTrue(worker.site_edge_active_path().exists())
            open_gate.side_effect=opened
            worker.reconcile_site_edge_after_archive(self.config,object(),(3,4))
            drive.assert_called_once();open_gate.assert_called_once()
            worker.reconcile_site_edge_after_archive(self.config,object(),(3,4))
            self.assertEqual(open_gate.call_count,2);drive.assert_called_once()

    def test_private_ready_failure_before_active_publication_rolls_back_but_uncertain_active_does_not(self):
        root,intent,ops=self.active_fixture();operations=self.fake_handoff()
        operations.verify_private_ready.return_value=False
        with mock.patch.object(worker,'SignedSiteEdgeHandoff',return_value=operations),mock.patch.object(worker,'open_active_site_edge') as opener:
            self.assertFalse(worker.reconcile_site_edge_after_archive(self.config,object(),(3,4)))
            operations.remove_owned_edge.assert_called_once();operations.restore_legacy.assert_called_once();opener.assert_not_called()
            self.assertFalse(worker.site_edge_pending_path().exists());self.assertFalse(worker.site_edge_active_path().exists())

    def test_uncertain_active_publication_preserves_exact_pending_for_replay_not_rollback(self):
        _,intent,ops=self.active_fixture();operations=self.fake_handoff()
        operations.verify_private_ready.return_value=True
        active=worker.site_edge_active_path();pending=worker.site_edge_pending_path();original=worker.fsync_dir
        def fail_after_publish(directory):
            if directory==active.parent and active.exists() and pending.exists():raise OSError('fixture uncertain active publication')
            return original(directory)
        with mock.patch.object(worker,'SignedSiteEdgeHandoff',return_value=operations),mock.patch.object(worker,'open_active_site_edge') as opener,mock.patch.object(worker,'fsync_dir',side_effect=fail_after_publish):
            with self.assertRaises(OSError):worker.reconcile_site_edge_after_archive(self.config,object(),(3,4))
            operations.remove_owned_edge.assert_not_called();opener.assert_not_called()
            self.assertTrue(active.exists());self.assertTrue(pending.exists())

    def test_retained_original_signature_and_manifest_are_verified_not_just_receipt(self):
        root,intent=self.setup_intent();lock=copy.deepcopy(self.lock)
        lock.pop('manifest_sha256');identity=hashlib.sha256(worker.canonical(lock).encode()).hexdigest()
        lock['manifest_sha256']=identity
        intent['enrollment']['manifest_sha256']=identity
        evidence=worker.site_edge_active_evidence(intent);evidence.mkdir(parents=True,mode=0o700)
        payload=worker.canonical(lock).encode();signature=b'fixture-signature'
        for name,data in (('release-lock.json',payload),('release-lock.json.sig',signature)):
            path=evidence/name;path.write_bytes(data);path.chmod(0o600)
        active={'intent':intent,'lock_sha256':hashlib.sha256(payload).hexdigest(),
                'signature_sha256':hashlib.sha256(signature).hexdigest()}
        with mock.patch.object(worker,'validate_lock'),mock.patch.object(worker,'verify_signature') as verify:
            self.assertEqual(worker.verify_retained_site_edge_lock(self.config,object(),active),lock)
            self.assertEqual(verify.call_args.args[:3],(payload,signature.decode(),b'verified key'))
            (evidence/'release-lock.json.sig').write_bytes(b'tampered')
            with self.assertRaises(worker.Refusal):worker.verify_retained_site_edge_lock(self.config,object(),active)
            self.assertEqual(verify.call_count,1)

    def test_active_receipt_not_published_if_actual_private_health_refuses(self):
        _,intent,ops=self.active_fixture();ops.verify_private_ready.return_value=False
        with self.assertRaises(worker.Refusal):worker.publish_site_edge_active(self.config,object(),(3,4),intent,ops)
        self.assertTrue(worker.site_edge_pending_path().exists());self.assertFalse(worker.site_edge_active_path().exists())

    def test_manual_directory_available_only_after_active_and_open_cause_survives_reconcile(self):
        root,intent,ops=self.active_fixture();context=worker.load_site_edge_handoff_profile(self.config,object(),(3,4),intent)
        manual=context['manual'];self.assertFalse((manual/'AVAILABLE').exists())
        self.assertTrue(worker.site_edge_manual_open(manual))
        worker.publish_site_edge_active(self.config,object(),(3,4),intent,ops)
        self.assertTrue((manual/'AVAILABLE').is_file());self.assertEqual(manual.stat().st_mode & 0o7777,0o1775)
        (manual/'OPEN').unlink()
        context=worker.qualified_active_site_edge(self.config,deps=object())
        self.assertFalse(worker.site_edge_manual_open(context['manual']))
        # Host requalification cannot silently reset the administrator's flag.
        self.assertFalse((manual/'OPEN').exists())
        old=manual.with_name('old-manual');manual.rename(old);manual.mkdir(mode=0o1775)
        with self.assertRaises(worker.Refusal):worker.qualified_active_site_edge(self.config,deps=object())

    def test_outer_plan_has_no_app_network_credentials_or_writable_host_mounts(self):
        root,intent=self.setup_intent()
        context=worker.load_site_edge_handoff_profile(self.config,object(),(3,4),intent)
        tls=root/'fixture-tls';tls.mkdir();acme=root/'fixture-acme';acme.mkdir()
        context['runtime']={**context['runtime'],'TLS_CERT_DIR':str(tls),'ACME_WEBROOT_DIR':str(acme)}
        plan=worker.site_edge_outer_plan(intent,context)
        self.assertEqual(plan['network'],'bridge')
        self.assertEqual(plan['bindings'],BINDINGS)
        self.assertEqual(plan['labels']['io.homecloud.site-edge.operation'],intent['operation'])
        self.assertTrue(all(mount['readonly'] for mount in plan['mounts']))
        self.assertEqual({mount['destination'] for mount in plan['mounts']}, {
            '/etc/nginx/nginx.conf','/etc/nginx/conf.d/default.conf','/etc/nginx/conf.d/00-site-edge-maps.conf',
            '/etc/nginx/conf.d/upgrade.conf','/edge-startup.sh','/edge-control.sh',
            '/usr/share/homecloud-site-edge/maintenance.html','/usr/share/homecloud-site-edge/maintenance.json',
            '/usr/share/homecloud-site-edge/maintenance-admin.html','/run/homecloud-site-manual',
            '/run/homecloud-site-private','/etc/nginx/tls','/var/www/acme'})
        args=worker.site_edge_outer_create_args(plan)
        self.assertIn('--read-only',args);self.assertIn('--cap-drop',args)
        self.assertNotIn('--privileged',args);self.assertNotIn('--env',args)
        self.assertEqual(args[-2:],[REF,'/edge-startup.sh'])
        context['runtime']['TLS_CERT_DIR']=str(tls)+',dst=/var/run/docker.sock'
        with self.assertRaises(worker.Refusal):worker.site_edge_outer_plan(intent,context)

    @unittest.skipUnless(os.environ.get('HOMECLOUD_SITE_EDGE_DOCKER_FIXTURE')=='1',
                         'explicit disposable Docker create/start fixture required')
    def test_real_outer_docker_create_matches_plan_and_closed_start_is_unprivileged_readonly(self):
        root,intent=self.setup_intent()
        context=worker.load_site_edge_handoff_profile(self.config,object(),(3,4),intent)
        tls=root/'fixture-tls';tls.mkdir();(tls/'current').mkdir();acme=root/'fixture-acme';acme.mkdir()
        subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=hc.example',
                        '-keyout',str(tls/'current'/'privkey.pem'),'-out',str(tls/'current'/'fullchain.pem')],
                        check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=15)
        context['runtime']={**context['runtime'],'TLS_CERT_DIR':str(tls),'ACME_WEBROOT_DIR':str(acme)}
        fixture=copy.deepcopy(intent)
        fixture['enrollment']['project']='hc-edge-fixture-'+__import__('uuid').uuid4().hex[:8]
        ref='ghcr.io/sv3t0v1k/homecloud-sec03-ingress@sha256:a293144287ad2034ed93a5e0b81f68ff2c6aae913a72dffd5516164db63909c2'
        image_id=subprocess.check_output(['docker','image','inspect','--format','{{.Id}}',ref],timeout=10).decode().strip()
        fixture['enrollment']['legacy_ingress'].update(image_ref=ref,image_id=image_id)
        plan=worker.site_edge_outer_plan(fixture,context)
        argv=worker.site_edge_outer_create_args(plan)
        def create(args):
            cid=subprocess.check_output(['docker',*args],timeout=30).decode().strip()
            self.assertRegex(cid,r'^[0-9a-f]{64}$')
            self.addCleanup(subprocess.run,['docker','rm','-f','-v',cid],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30)
            return cid
        cid=create(argv)
        inspected=json.loads(subprocess.check_output(['docker','container','inspect',cid],timeout=10))[0]
        self.assertEqual(inspected['State']['Status'],'created') # no published live listener
        if inspected['HostConfig']['PortBindings'] == plan['bindings']:
            worker.verify_site_edge_outer_inspection(plan,inspected,running=False)
        else:
            # Some desktop sandboxes intentionally rewrite requested public
            # bindings to ephemeral loopback. Never weaken the production proof
            # or bypass that protection: demonstrate that the plan refuses.
            with self.assertRaises(worker.Refusal):worker.verify_site_edge_outer_inspection(plan,inspected,running=False)
            print('SITE_EDGE_FIXTURE_PUBLIC_BINDING_REWRITTEN_REFUSED')
        subprocess.check_call(['docker','rm',cid],stdout=subprocess.DEVNULL,timeout=15)
        # Same real pinned container spec, but strip publications and use network
        # none for startup qualification on this host. Never expose a port.
        fixture_args=[];i=0
        while i<len(argv):
            if argv[i]=='--publish': i+=2;continue
            if argv[i]=='--network':fixture_args.extend(('--network','none'));i+=2;continue
            fixture_args.append(argv[i]);i+=1
        cid=create(fixture_args)
        fixture_plan={**plan,'bindings':{},'network':'none'}
        inspected=json.loads(subprocess.check_output(['docker','container','inspect',cid],timeout=10))[0]
        local=json.loads(subprocess.check_output(['docker','image','inspect',ref],timeout=10))[0]
        signed=release_lock();signed['production_qualification']['runtime']['ingress']={
            'platform_digest':ref.rsplit('@',1)[1],
            'config_digest':'sha256:f3d1edf532955afec350ee54607b73577ca08e4e4a7b531fd34c1cd13429b56e'}
        descriptor=worker.verify_site_edge_ingress_image_identity(signed,ref,image_id,inspected,local)
        fixture_plan['manifest_descriptor']=descriptor
        worker.verify_site_edge_outer_inspection(fixture_plan,inspected,running=False)
        if descriptor is not None:
            altered_manifest=copy.deepcopy(inspected);altered_manifest['ImageManifestDescriptor']['digest']='sha256:'+'0'*64
            with self.assertRaises(worker.Refusal):worker.verify_site_edge_outer_inspection(fixture_plan,altered_manifest,running=False)
        print('SITE_EDGE_ACTUAL_SIGNED_IMAGE_IDENTITY_PASS')
        altered=copy.deepcopy(inspected);altered['HostConfig']['Privileged']=True
        with self.assertRaises(worker.Refusal):worker.verify_site_edge_outer_inspection(fixture_plan,altered,running=False)
        with self.assertRaises(worker.Refusal):worker.verify_site_edge_outer_inspection(fixture_plan,altered,running=None)
        restarting=copy.deepcopy(inspected)
        restarting['State'].update(Status='restarting',Running=True,Restarting=True)
        self.assertEqual(worker.verify_site_edge_outer_inspection(fixture_plan,restarting,running=None),cid)
        with self.assertRaises(worker.Refusal):worker.verify_site_edge_outer_inspection(fixture_plan,restarting,running=True)
        subprocess.check_call(['docker','start',cid],stdout=subprocess.DEVNULL,timeout=20)
        import time
        deadline=time.monotonic()+12
        while time.monotonic()<deadline:
            probe=subprocess.run(['docker','exec',cid,'wget','-S','-O-','--timeout=2','--no-check-certificate',
                                  '--header','Host: hc.example','https://127.0.0.1/'],capture_output=True,timeout=3)
            if b'HTTP/1.1 503' in probe.stderr: break
            time.sleep(.2)
        else:
            self.fail(subprocess.run(['docker','logs',cid],capture_output=True,timeout=10).stderr.decode()[-1500:])

    @unittest.skipUnless(os.environ.get('HOMECLOUD_SITE_EDGE_DRAIN_FIXTURE'),
                         'explicit disposable PostgreSQL fixture required')
    def test_real_postgres_exclusive_drain_spans_durable_admission_intent(self):
        # Never connect to a caller's database by URL; only our explicitly
        # labelled, no-network disposable fixture container is eligible.
        fixture = os.environ['HOMECLOUD_SITE_EDGE_DRAIN_FIXTURE']
        self.assertRegex(fixture,r'^hc-site-edge-fixture-[0-9a-f]{12}$')
        inspect = json.loads(subprocess.check_output(['docker','container','inspect',fixture],timeout=10))[0]
        self.assertEqual(inspect['Name'],'/'+fixture)
        self.assertEqual(inspect['Config']['Labels'].get('io.homecloud.test-fixture'),'site-edge-drain')
        self.assertEqual(inspect['Config']['Image'],
            'ghcr.io/sv3t0v1k/homecloud-sec02c-postgres@sha256:a1a9941e37135c7fd3d0862607713967b1fe83ed7b50d36817935054d2d19b59')
        self.assertEqual(inspect['HostConfig']['NetworkMode'],'none')
        self.assertFalse(inspect['HostConfig']['PortBindings'])
        self.assertTrue(all(mount.get('Type') == 'volume' for mount in inspect['Mounts']))
        argv=['docker','exec','-i',fixture,'psql','-X','-Atqw','-v','ON_ERROR_STOP=1',
              '-U','postgres','-d','hc_site_edge_fixture']
        def sql(statement):
            output=subprocess.check_output([*argv,'-c',statement],timeout=15)
            return output.decode().strip()
        sql('CREATE TABLE public.upload_sessions(status text); '
            'CREATE TABLE public.ssd_finalization_operations(state text,"cleanupState" text); '
            'CREATE TABLE public.file_copy_operations(state text); '
            'CREATE TABLE public.external_library_uploads(state text);')
        root,_,proof=self.setup_materialization(); (root/'maintenance').mkdir(mode=0o711)
        marker=root/'maintenance'/'site-edge.pending.json'
        self.stack.enter_context(mock.patch.object(worker,'read_upload_lifecycle_contract',return_value={'mode':'on'}))
        self.stack.enter_context(mock.patch.object(worker,'bind_ssd_drain_session',return_value=(
            lambda deadline:worker.SSDDrainPostgresSession(argv,os.environ.copy(),deadline,external=True),lambda:None)))
        original=worker.ssd_update_drain
        with mock.patch.object(worker,'ssd_update_drain',side_effect=lambda factory,confirm: original(factory,confirm,timeout=3)):
            sql("INSERT INTO public.upload_sessions VALUES ('pending')")
            with self.assertRaises(worker.SSDUpdateDrainBusy):
                worker.begin_site_edge_enrollment_intent(self.config,object(),(3,4),proof)
        self.assertFalse(marker.exists())
        sql('DELETE FROM public.upload_sessions')
        key=worker.SSD_UPDATE_ADMISSION_LOCK_KEY
        write=worker.write_private_file
        observed=[]
        def publish(path,payload,*args,**kwargs):
            if path == marker:
                observed.append(sql(f'SELECT pg_try_advisory_lock_shared({key}::bigint)'))
            return write(path,payload,*args,**kwargs)
        with mock.patch.object(worker,'write_private_file',side_effect=publish):
            receipt=worker.begin_site_edge_enrollment_intent(self.config,object(),(3,4),proof)
        self.assertEqual(observed,['f'])
        self.assertEqual(sql(f'SELECT pg_try_advisory_lock_shared({key}::bigint)'),'t')
        self.assertEqual(worker.read_site_edge_enrollment_intent(),receipt)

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
        base = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        (base / 'status').mkdir(); (base / 'inbox').mkdir()
        self.stack.enter_context(mock.patch.object(worker, 'BASE_DIR', base))
        lock = release_lock(); self.lock = lock
        signed_bytes = b'exact signed installed generation'
        self.runtime_proof = {'manifest_sha256': MANIFEST, 'project': 'hc-prod',
                              'runtime_sha256': RUNTIME, 'upload': {'mode':'on'},
                              'containers': {'ingress': {'container_id': CONTAINER,
                                                        'image_id': CONFIG_IMAGE,
                                                        'config_hash':'8'*64}}}
        self.original_smoke_https=worker.smoke_https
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
            observe_site_edge_ingress_identity=None,
            smoke_https=None,
        ).items():
            self.mocks[name] = self.stack.enter_context(mock.patch.object(worker,name,return_value=result))
        return base

    def call(self):
        return worker.qualify_site_edge_enrollment_after_update(getattr(self,'config',CONFIG), object(), (3,4))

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

    def test_preflight_persists_platform_descriptor_and_rechecks_after_private_health(self):
        self.setup_qualification();self.runtime_proof['containers']['ingress']['image_id']=IMAGE
        descriptor={'digest':IMAGE,'mediaType':'application/vnd.oci.image.manifest.v1+json','size':1807,
                    'platform':{'os':'linux','architecture':'amd64'}}
        self.mocks['observe_site_edge_ingress_identity'].return_value=descriptor
        proof=self.call()
        self.assertEqual(proof['legacy_ingress']['manifest_descriptor'],descriptor)
        self.assertEqual(self.mocks['observe_site_edge_ingress_identity'].call_count,2)
        self.mocks['observe_site_edge_ingress_identity'].side_effect=[descriptor,{**descriptor,'size':999}]
        with self.assertRaises(worker.Refusal):self.call()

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
    if sys.argv[1:] == ['--fast']:
        # The existing installer lane deliberately rejects skipped tests. Run
        # all deterministic source/state tests, with native Docker/PG fixtures
        # separately opt-in and never counted as qualified by this lane.
        native={'test_real_compose_overlay_removes_only_public_ports_and_replaces_exact_target',
                'test_real_outer_docker_create_matches_plan_and_closed_start_is_unprivileged_readonly',
                'test_real_postgres_exclusive_drain_spans_durable_admission_intent'}
        names=unittest.defaultTestLoader.getTestCaseNames(SiteEdgeEnrollmentTest)
        suite=unittest.TestSuite(SiteEdgeEnrollmentTest(name) for name in names if name not in native)
        sys.exit(0 if unittest.TextTestRunner().run(suite).wasSuccessful() else 1)
    unittest.main()
