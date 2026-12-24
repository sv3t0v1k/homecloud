import copy
import json
import importlib.util
from pathlib import Path
import unittest


SPEC = importlib.util.spec_from_file_location(
    'update_compatibility', Path(__file__).with_name('update-compatibility.py'))
compatibility = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(compatibility)

OLD_ROOT = '/opt/homecloud/repo'
NEW_ROOT = '/opt/homecloud/staged'
APP_ROLES = ('backend', 'frontend')
MIGRATION_DIR = 'backend/src/migrations/'
MIGRATIONS = (
    ('1746824900000', 'CreateUsersTable'),
    ('1746824910000', 'CreateFoldersTable'),
    ('1746824920000', 'CreateFilesTable'),
)


def digest(byte):
    return 'sha256:' + byte * 64


def migration_lock(items):
    return {
        'schema_migrations': [name + stamp for stamp, name in items],
        'source_files': {
            f'{MIGRATION_DIR}{stamp}-{name}.ts': str(index) * 64
            for index, (stamp, name) in enumerate(items)
        },
    }


def bind(source, target, read_only=False):
    return {
        'type': 'bind', 'source': source, 'target': target,
        'read_only': read_only, 'bind': {'create_host_path': False},
    }


def rendered(root, revision):
    refs = {
        role: f'ghcr.io/acme/{role}@{digest(revision)}'
        for role in ('db', *APP_ROLES, 'ingress')
    }
    lock = migration_lock(MIGRATIONS[:2])
    lock['images'] = {
        role: {'repository': f'ghcr.io/acme/{role}', 'digest': digest(revision)}
        for role in APP_ROLES
    }
    lock['production_qualification'] = {'runtime': {
        role: {'platform_digest': digest(revision)} for role in ('postgres', 'ingress')
    }}
    lock['source_files'].update({
        'deploy/linux/startup-gate.sh': 'a' * 64,
        'deploy/ingress/template.conf': 'b' * 64,
        'deploy/ingress/new-template.conf': 'c' * 64,
    })
    services = {
        role: {
            'image': ref, 'platform': 'linux/amd64', 'restart': 'unless-stopped',
            'environment': {}, 'healthcheck': {'test': ['CMD', role + '-check']},
        }
        for role, ref in refs.items()
    }
    for role, data, target, command in (
        ('db', '/data/ssd/db', '/var/lib/postgresql/data', ['postgres']),
        ('backend', '/data/hdd/storage', '/storage', ['node', 'dist/main.js']),
    ):
        services[role].update({
            'entrypoint': ['sh', '/run/homecloud/startup-gate.sh', role],
            'command': command,
            'volumes': [
                bind(data, target),
                bind(root + '/deploy/linux/startup-gate.sh', '/run/homecloud/startup-gate.sh', True),
                bind(f'/etc/homecloud/startup-{role}.gate', '/run/homecloud/startup.gate', True),
                bind('/proc/1/mountinfo', '/run/homecloud/host-mountinfo', True),
                bind('/dev', '/run/homecloud/dev', True),
                bind(f'{data}/../.homecloud-{role}', '/run/homecloud/volume-marker', True),
            ],
        })
    services['backend'].update({
        'user': '1001:65533',
        'environment': {'JWT_SECRET': 'dummy', 'UPDATE_CHANNEL': 'release'},
    })
    services['backend']['volumes'].append(
        bind('/etc/homecloud/maintenance', '/run/homecloud/maintenance', True))
    services['ingress']['volumes'] = [
        bind(root + '/deploy/ingress/template.conf', '/etc/nginx/templates/default.conf.template', True),
        bind('/etc/homecloud/tls', '/etc/nginx/tls', True),
    ]
    return {'name': 'homecloud', 'services': services}, lock, refs


class CompatibilityTests(unittest.TestCase):
    def setUp(self):
        self.installed, self.installed_lock, _ = rendered(OLD_ROOT, 'a')
        self.candidate, self.candidate_lock, self.candidate_refs = rendered(NEW_ROOT, 'b')

    def check_compose(self, **kwargs):
        return compatibility.check_compose(
            self.installed, self.candidate, installed_root=OLD_ROOT, candidate_root=NEW_ROOT,
            installed_lock=self.installed_lock, candidate_lock=self.candidate_lock,
            **kwargs,
        )

    def test_append_only_history_binds_timestamp_name_and_content(self):
        original = migration_lock(MIGRATIONS[:2])
        candidate = migration_lock(MIGRATIONS)
        self.assertEqual(
            compatibility.check_migrations(original, candidate), ('CreateFilesTable1746824920000',))
        mutated = copy.deepcopy(candidate)
        mutated['source_files'][next(iter(original['source_files']))] = 'f' * 64
        with self.assertRaisesRegex(compatibility.Incompatible, 'MIGRATION_HISTORY_CHANGED'):
            compatibility.check_migrations(original, mutated)
        reordered = copy.deepcopy(candidate)
        reordered['schema_migrations'].reverse()
        backfilled = migration_lock((('1746824890000', 'Earlier'), *MIGRATIONS))
        duplicate_stamp = migration_lock((*MIGRATIONS[:2], ('1746824910000', 'Extra')))
        for rejected in (reordered, backfilled, duplicate_stamp):
            with self.subTest(rejected=rejected), self.assertRaises(compatibility.Incompatible):
                compatibility.check_migrations(original, rejected)

    def test_database_history_is_validated_in_execution_order(self):
        lock = migration_lock(MIGRATIONS[:2])
        rows = [(int(stamp), name + stamp) for stamp, name in MIGRATIONS[:2]]
        compatibility.check_applied_migrations(lock, rows)
        for rejected in (rows[::-1], rows[:1], [(rows[0][0] + 1, rows[0][1]), rows[1]]):
            with self.subTest(rejected=rejected), self.assertRaisesRegex(
                compatibility.Incompatible, 'APPLIED_MIGRATION_HISTORY_MISMATCH',
            ):
                compatibility.check_applied_migrations(lock, rejected)

    def test_compose_allows_qualified_images_and_signed_asset_relocation(self):
        self.candidate['services']['ingress']['volumes'][0]['source'] = (
            NEW_ROOT + '/deploy/ingress/new-template.conf')
        self.candidate['services']['ingress']['mem_limit'] = '256m'
        self.assertEqual(self.check_compose(), self.candidate_refs)

    def test_explicit_share_policy_transition(self):
        environment = self.candidate['services']['backend']['environment']

        environment.update({
            'SHARE_MIME_POLICY': 'all',
            'ALLOWED_SHARE_MIME_TYPES': None,
            'MAX_SHARE_SIZE': None,
            'MAX_PUBLIC_ARCHIVE_BYTES': None,
        })

        with self.assertRaisesRegex(
            compatibility.Incompatible, 'SHARE_POLICY_WORKER_REQUIRED',
        ):
            self.check_compose()

        with self.assertRaisesRegex(
            compatibility.Incompatible, 'BOUND_ROLLBACK_WORKER_REQUIRED',
        ):
            self.check_compose(share_policy_verified=True)

        with self.assertRaisesRegex(
            compatibility.Incompatible, 'SHARE_POLICY_RUNTIME_CHANGED',
        ):
            self.check_compose(
                share_policy_verified=True,
                bound_rollback_admission=True,
            )

        options = {
            'share_policy_verified': True,
            'bound_rollback_admission': True,
            'share_policy_transition': (
                {}, {'SHARE_MIME_POLICY': 'all'},
            ),
        }

        self.assertEqual(
            self.check_compose(**options), self.candidate_refs,
        )

        environment['JWT_SECRET'] = 'foreign'

        with self.assertRaisesRegex(
            compatibility.Incompatible, 'COMPOSE_SERVICE_CONTRACT_CHANGED',
        ):
            self.check_compose(**options)

    def test_structural_changes_refused_before_any_host_operation(self):
        expected = {
            'extra service': ('COMPOSE_PROJECT_MISMATCH', lambda s: s.update(redis={})),
            'privileged': ('COMPOSE_SERVICE_CONTRACT_CHANGED', lambda s: s['db'].update(privileged=True)),
            'logging plugin': ('COMPOSE_SERVICE_CONTRACT_CHANGED', lambda s: s['db'].update(logging={'driver': 'syslog'})),
            'root identity': ('COMPOSE_SERVICE_CONTRACT_CHANGED', lambda s: s['backend'].update(user='root')),
            'restart': ('COMPOSE_SERVICE_CONTRACT_CHANGED', lambda s: s['db'].update(restart='always')),
            'database bind': ('COMPOSE_MOUNT_CONTRACT_CHANGED', lambda s: s['db']['volumes'][0].update(source='/fresh')),
            'writable TLS': ('COMPOSE_MOUNT_CONTRACT_CHANGED', lambda s: s['ingress']['volumes'][1].update(read_only=False)),
            'start bypass': ('COMPOSE_SERVICE_CONTRACT_CHANGED', lambda s: s['db'].update(entrypoint=['postgres'])),
            'environment drift': ('COMPOSE_SERVICE_CONTRACT_CHANGED', lambda s: s['backend']['environment'].update(JWT_SECRET='changed')),
            'unsigned asset': ('UNSIGNED_COMPOSE_ASSET', lambda s: s['ingress']['volumes'][0].update(source=NEW_ROOT + '/unsigned')),
            'unqualified image': ('UNQUALIFIED_RUNTIME_IMAGE', lambda s: s['db'].update(image='ghcr.io/acme/db@' + digest('e'))),
        }
        for description, (reason, edit) in expected.items():
            with self.subTest(description=description):
                self.candidate, self.candidate_lock, _ = rendered(NEW_ROOT, 'b')
                edit(self.candidate['services'])
                with self.assertRaisesRegex(compatibility.Incompatible, reason):
                    self.check_compose()

    def test_ssd_explicit_off_preserves_compatibility(self):
        for project in (self.installed, self.candidate):
            project['services']['backend']['environment'].update(
                UPLOAD_SSD_ENABLED='false', UPLOAD_SSD_RECOVERY_MODE='manual')
        self.assertEqual(self.check_compose(), self.candidate_refs)

    def test_matching_ssd_on_is_not_lifecycle_qualification(self):
        for project in (self.installed, self.candidate):
            project['services']['backend']['environment'].update(
                UPLOAD_SSD_ENABLED='true', UPLOAD_SSD_RECOVERY_MODE='manual')
            project['services']['backend']['volumes'].append(
                bind('/srv/upload/homecloud-upload', '/ssd'))
        with self.assertRaisesRegex(compatibility.Incompatible, 'UPLOAD_SSD_LIFECYCLE_NOT_QUALIFIED'):
            self.check_compose()

    def test_ssd_mapping_or_gate_in_either_generation_refused(self):
        for project in (self.installed, self.candidate):
            with self.subTest(project=project['name']):
                backend = project['services']['backend']
                backend['environment']['UPLOAD_SSD_PATH'] = ''
                with self.assertRaisesRegex(compatibility.Incompatible, 'UPLOAD_SSD_LIFECYCLE_NOT_QUALIFIED'):
                    self.check_compose()
                del backend['environment']['UPLOAD_SSD_PATH']
                backend['volumes'].append(bind('/etc/homecloud/startup-upload.gate',
                                               '/run/homecloud/startup-upload.gate', True))
                with self.assertRaisesRegex(compatibility.Incompatible, 'UPLOAD_SSD_LIFECYCLE_NOT_QUALIFIED'):
                    self.check_compose()
                backend['volumes'].pop()

    def test_ssd_environment_on_other_service_refused(self):
        self.candidate['services']['db']['environment']['UPLOAD_SSD_ENABLED'] = 'false'
        with self.assertRaisesRegex(compatibility.Incompatible, 'UPLOAD_SSD_LIFECYCLE_NOT_QUALIFIED'):
            self.check_compose()

    def test_postgres_requires_observed_same_major_and_no_downgrade(self):
        compatibility.check_postgres_compatibility('16\n', '16.15', '16.16')
        for current, candidate in (('16.15', '17.1'), ('16.15', '16.14'), ('15.9', '16.16')):
            with self.subTest(current=current, candidate=candidate), self.assertRaisesRegex(
                compatibility.Incompatible, 'POSTGRES_VERSION_INCOMPATIBLE',
            ):
                compatibility.check_postgres_compatibility('16', current, candidate)


class UploadComposeCompatibilityTests(unittest.TestCase):
    def setUp(self):
        self.installed, self.installed_lock, _ = rendered(OLD_ROOT, 'a')
        self.candidate, self.candidate_lock, self.refs = rendered(NEW_ROOT, 'b')
        self.expected = {'environment': {
            'UPLOAD_SSD_ENABLED': 'true', 'UPLOAD_SSD_RECOVERY_MODE': 'manual',
            'UPLOAD_SSD_PATH': '/ssd', 'UPLOAD_SSD_MOUNT_SOURCE': '/dev/sdc1',
            'UPLOAD_SSD_MOUNT_ROOT': '/homecloud-upload', 'UPLOAD_SSD_FS_TYPE': 'ext4',
        }, 'volumes': [bind('/srv/upload/homecloud-upload', '/ssd'),
                       bind('/etc/homecloud/startup-upload.gate', '/run/homecloud/startup-upload.gate', True)]}
        for project in (self.installed, self.candidate):
            backend = project['services']['backend']
            backend['environment'].update(self.expected['environment'])
            backend['volumes'].extend(copy.deepcopy(self.expected['volumes']))

    def check(self):
        return compatibility.check_upload_compose(
            self.installed, self.candidate, upload_backend=self.expected,
            installed_root=OLD_ROOT, candidate_root=NEW_ROOT,
            installed_lock=self.installed_lock, candidate_lock=self.candidate_lock)

    def test_exact_on_and_implicit_rw(self):
        before = copy.deepcopy(self.installed)
        self.candidate['services']['backend']['volumes'][-2].pop('read_only')
        self.assertEqual(self.check(), self.refs)
        self.assertEqual(self.installed, before)

    def test_matching_wrong_on_contract_refused(self):
        for project in (self.installed, self.candidate):
            project['services']['backend']['environment']['UPLOAD_SSD_MOUNT_SOURCE'] = '/dev/sdd1'
        with self.assertRaisesRegex(compatibility.Incompatible, 'UPLOAD_SSD_COMPOSE_CONTRACT_CHANGED'):
            self.check()

    def test_missing_extra_or_changed_backend_artifact_refused(self):
        original = copy.deepcopy(self.candidate)
        for edit in (lambda b: b['volumes'].pop(),
                     lambda b: b['volumes'].append(copy.deepcopy(b['volumes'][-1])),
                     lambda b: b['volumes'][-2]['bind'].update(create_host_path=True),
                     lambda b: b['volumes'][-1].update(read_only=False),
                     lambda b: b['environment'].update(UPLOAD_SSD_EXTRA='x'),
                     lambda b: b['environment'].update(UPLOAD_SSD_ENABLED='false')):
            self.candidate = copy.deepcopy(original)
            edit(self.candidate['services']['backend'])
            with self.assertRaisesRegex(compatibility.Incompatible, 'UPLOAD_SSD_COMPOSE_CONTRACT_CHANGED'):
                self.check()

    def test_alias_or_other_service_refused(self):
        original = copy.deepcopy(self.candidate)
        for role, source, target in (
            ('db', '/srv/upload', '/rogue'),
            ('backend', '/srv/upload/homecloud-upload/chunk', '/alias'),
            ('frontend', '/unrelated', '/run/homecloud'),
            ('ingress', '/etc/homecloud', '/alias'),
            ('backend', '/unrelated', '/ssd/nested'),
        ):
            self.candidate = copy.deepcopy(original)
            self.candidate['services'][role].setdefault('volumes', []).append(bind(source, target))
            with self.assertRaisesRegex(compatibility.Incompatible, 'UPLOAD_SSD_COMPOSE_CONTRACT_CHANGED'):
                self.check()
        self.candidate = copy.deepcopy(original)
        self.candidate['services']['db']['environment']['UPLOAD_SSD_ENABLED'] = 'true'
        with self.assertRaisesRegex(compatibility.Incompatible, 'UPLOAD_SSD_COMPOSE_CONTRACT_CHANGED'):
            self.check()

    def test_unrelated_security_change_still_refused(self):
        self.candidate['services']['backend']['environment']['JWT_SECRET'] = 'changed'
        with self.assertRaisesRegex(compatibility.Incompatible, 'COMPOSE_SERVICE_CONTRACT_CHANGED'):
            self.check()

    def test_operational_api_remains_off_only(self):
        with self.assertRaisesRegex(compatibility.Incompatible, 'UPLOAD_SSD_LIFECYCLE_NOT_QUALIFIED'):
            compatibility.check_compose(self.installed, self.candidate,
                installed_root=OLD_ROOT, candidate_root=NEW_ROOT,
                installed_lock=self.installed_lock, candidate_lock=self.candidate_lock)


class NfsExternalComposeCompatibilityTests(unittest.TestCase):
    def setUp(self):
        UploadComposeCompatibilityTests.setUp(self)
        self.before=copy.deepcopy(self.candidate)
        self.source={'version':2,'kind':'nfs4-readonly','key':'nas','server':'10.77.0.1','exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys','rootHandleSha256':'a'*64,'markerSha256':'b'*64}
        self.external={'environment':{'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[]','HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':'','HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES':json.dumps([self.source],sort_keys=True,separators=(',',':'))},'volumes':[bind('/mnt/homecloud-external/nas','/external-libraries/nas',True)]}

    def project(self, external):
        project=copy.deepcopy(self.before);backend=project['services']['backend']
        backend['environment'].update(external['environment']);backend['volumes'].extend(copy.deepcopy(external['volumes']))
        return project

    def test_exact_nfs_only_wrapper_and_mixed_local_strip(self):
        self.assertEqual(compatibility.without_qualified_external(self.project(self.external),self.external),self.before)
        mixed=copy.deepcopy(self.external)
        mixed['environment']['HOMECLOUD_EXTERNAL_LIBRARY_SOURCES']='[{"key":"disk","root":"/external-libraries/disk"}]'
        mixed['environment']['HOMECLOUD_EXTERNAL_LIBRARY_WRITERS']='disk'
        mixed['volumes'] += [bind('/mnt/homecloud-external/disk','/external-libraries/disk',True),bind('/mnt/homecloud-external/disk','/external-deposits/disk')]
        self.assertEqual(compatibility.without_qualified_external(self.project(mixed),mixed),self.before)

    def test_nfs_writer_direct_mount_conflicting_key_or_mutable_claim_refused(self):
        for edit in (
            lambda e:e['environment'].update(HOMECLOUD_EXTERNAL_LIBRARY_WRITERS='nas'),
            lambda e:e['volumes'][0].update(read_only=False),
            lambda e:e['volumes'][0].update(source='/mnt/homecloud-external/nas/export'),
            lambda e:e['volumes'][0].update(target='/external-libraries/nas/export'),
            lambda e:e['environment'].update(HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES=json.dumps([{**self.source,'root':'/etc'}])),
            lambda e:e['environment'].update(HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES=json.dumps([{**self.source,'kind':'nfs-rw'}])),
            lambda e:e['environment'].update(HOMECLOUD_EXTERNAL_LIBRARY_SOURCES='[{"key":"nas","root":"/external-libraries/nas"}]'),
            lambda e:e['environment'].update(HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES=json.dumps([self.source,self.source])),
        ):
            bad=copy.deepcopy(self.external);edit(bad)
            with self.subTest(edit=edit),self.assertRaises(compatibility.Incompatible):
                compatibility.without_qualified_external(self.project(bad),bad)

    def test_missing_qualified_profile_cannot_smuggle_nfs_env_or_mount(self):
        with self.assertRaises(compatibility.Incompatible):
            compatibility.without_qualified_external(self.project(self.external),None)


class ExternalComposeCompatibilityTests(unittest.TestCase):
    def setUp(self):
        UploadComposeCompatibilityTests.setUp(self)
        self.before = copy.deepcopy(self.candidate)
        self.external = {'environment': {
            'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES': '[{"key":"archive","root":"/external-libraries/archive"}]',
            'HOMECLOUD_EXTERNAL_LIBRARY_WRITERS': 'archive',
            'HOMECLOUD_EXTERNAL_LINK_REGISTRY': '{"device":"123","inode":"2","birthtimeNs":"300"}',
        }, 'volumes': [
            bind('/mnt/homecloud-external/archive', '/external-libraries/archive', True),
            bind('/mnt/homecloud-external/archive', '/external-deposits/archive'),
            bind('/mnt/homecloud-guest-registry', '/external-link-registry'),
        ]}
        backend = self.candidate['services']['backend']
        backend['environment'].update(self.external['environment'])
        backend['volumes'].extend(copy.deepcopy(self.external['volumes']))

    def check(self):
        candidate = compatibility.without_qualified_external(self.candidate, self.external)
        return compatibility.check_upload_compose(
            self.installed, candidate, upload_backend=self.expected,
            installed_root=OLD_ROOT, candidate_root=NEW_ROOT,
            installed_lock=self.installed_lock, candidate_lock=self.candidate_lock)

    def test_external_only_removal_and_ssd(self):
        original = copy.deepcopy(self.candidate)
        self.assertEqual(compatibility.without_qualified_external(self.candidate, self.external), self.before)
        self.assertEqual(self.check(), self.refs)
        self.assertEqual(self.candidate, original)
        self.assertIs(compatibility.without_qualified_external(self.before, None), self.before)
        self.candidate['services']['backend']['volumes'][-1].pop('read_only')
        self.assertEqual(self.check(), self.refs)

    def test_invalid_external_projection(self):
        original = copy.deepcopy(self.candidate)
        for edit in (
            lambda project, backend: backend['volumes'].pop(),
            lambda project, backend: backend['volumes'][-1]['bind'].update(create_host_path=True),
            lambda project, backend: backend['volumes'][-3].update(read_only=False),
            lambda project, backend: backend['volumes'].append(copy.deepcopy(backend['volumes'][-1])),
            lambda project, backend: backend['environment'].update(HOMECLOUD_EXTERNAL_LIBRARY_UNKNOWN='x'),
            lambda project, backend: project['services']['db']['environment'].update(self.external['environment']),
        ):
            with self.subTest(edit=edit):
                self.candidate = copy.deepcopy(original)
                edit(self.candidate, self.candidate['services']['backend'])
                with self.assertRaisesRegex(compatibility.Incompatible, 'EXTERNAL_LIBRARY_COMPOSE_CONTRACT_CHANGED'):
                    compatibility.without_qualified_external(self.candidate, self.external)

    def test_mount_namespaces_and_aliases_reserved_even_without_profile(self):
        for origin, target in (
            ('/data', '/external-libraries'),
            ('/data', '/external-libraries/unknown'),
            ('/data', '/external-link-registry/child'),
            ('/mnt/homecloud-external/archive/child', '/alias'),
            ('/mnt', '/alias'),
            ('/mnt/homecloud-guest-registry', '/alias'),
        ):
            with self.subTest(origin=origin, target=target):
                project = copy.deepcopy(self.before)
                project['services']['frontend'].setdefault('volumes', []).append(bind(origin, target))
                with self.assertRaisesRegex(compatibility.Incompatible, 'EXTERNAL_LIBRARY_COMPOSE_CONTRACT_CHANGED'):
                    compatibility.without_qualified_external(project, None)

    def test_malformed_expected_contract_is_rejected(self):
        for edit in (
            lambda expected: expected['volumes'][0].update(source='/mnt/unapproved/archive'),
            lambda expected: expected['environment'].update(HOMECLOUD_EXTERNAL_LIBRARY_WRITERS='unknown'),
            lambda expected: expected['environment'].update(HOMECLOUD_EXTERNAL_LIBRARY_SOURCES='not JSON'),
        ):
            bad = copy.deepcopy(self.external)
            edit(bad)
            with self.assertRaisesRegex(compatibility.Incompatible, 'EXTERNAL_LIBRARY_COMPOSE_CONTRACT_CHANGED'):
                compatibility.without_qualified_external(self.candidate, bad)

    def test_existing_off_contract(self):
        old, old_lock, _ = rendered(OLD_ROOT, 'a')
        new, new_lock, refs = rendered(NEW_ROOT, 'b')
        backend = new['services']['backend']
        backend['environment'].update(self.external['environment'])
        backend['volumes'].extend(copy.deepcopy(self.external['volumes']))
        self.assertEqual(compatibility.check_compose(old,
            compatibility.without_qualified_external(new, self.external),
            installed_root=OLD_ROOT, candidate_root=NEW_ROOT,
            installed_lock=old_lock, candidate_lock=new_lock), refs)


if __name__ == '__main__':
    unittest.main()
