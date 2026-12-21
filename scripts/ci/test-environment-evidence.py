#!/usr/bin/env python3
"""Fail-closed scope/freshness tests; no filesystem scan is executed locally."""
import copy
import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('environment_evidence', Path(__file__).with_name('environment-evidence.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime.now(timezone.utc)
        self.db = dict(Version=2, UpdatedAt=(self.now - timedelta(hours=1)).isoformat(),
                       DownloadedAt=self.now.isoformat(), NextUpdate=(self.now + timedelta(hours=4)).isoformat())
        self.evidence = dict(source_kind='actual-job-filesystem', environment_id='backend', platform='linux/x86_64',
                             workspace='/checkout', rootfs_excluded_dirs=['/proc', '/checkout'],
                             component_target='/checkout/backend/node_modules', rootfs_artifact_name='runner-host', executed_tools_target='/evidence/executed-tools', executed_tools=[dict(id='trivy', version=dict(exit_code=0, stdout='Version: 0.77.0'))], source_commit='a' * 40,
                             global_npm_manifests=[dict(name='npm', version='11.0.0', path='/usr/lib/node_modules/npm/package.json'), dict(name='bundled', version='1.0.0', path='/usr/lib/node_modules/npm/node_modules/bundled/package.json')],
                             global_npm_inventory=dict(exit_code=0, stdout=json.dumps({'dependencies': {'npm': {'version': '11.0.0'}}})),
                             global_npm_root={'exit_code': 0, 'stdout': '/usr/lib/node_modules'},
                             component_npm_manifests=[dict(name='example', version='1.0.0', path='/checkout/backend/node_modules/example/package.json')],
                             component_npm_inventory=dict(exit_code=0, stdout=json.dumps({'dependencies': {'example': {'version': '1.0.0'}}})),
                             os_package_inventory={'exit_code': 0, 'stdout': 'libc\t1\tamd64\tinstalled'},
                             tools={'node': {'exit_code': 0}, 'npm': {'exit_code': 0}})
        github = dict(
            run_id='123', run_attempt='1', sha='b'*40,
            job='backend', runner_environment='github-hosted',
            runner_os='Linux', runner_arch='X64',
            image_os='ubuntu24', image_version='20261018.1.0',
        )
        self.evidence.update(
            github=github,
            os_release='ID=ubuntu\nVERSION_ID="24.04"\n',
            runner_minimization=dict(
                format=module.minimization_module().FORMAT,
                source_commit=self.evidence['source_commit'],
                github=github,
                removed_paths=[module.minimization_module().TARGET],
                absent_after=True,
                status='REMOVED_BEFORE_WORKLOAD',
                rootfs_scope_changed=False,
            ),
        )
        self.refresh_backend_baseline()
        self.reports = {
            'tools': dict(ArtifactType='filesystem', ArtifactName='/evidence/executed-tools', Trivy={'Version':'0.77.0'}, Results=[dict(Class='lang-pkgs', Type='gobinary', Target='trivy', Packages=[dict(Name='github.com/aquasecurity/trivy', Version='v0.77.0')])]),
            'rootfs': dict(ArtifactType='filesystem', ArtifactName='runner-host', Trivy={'Version': '0.77.0'},
                           Results=[dict(Class='os-pkgs', Packages=[{'Name': 'libc', 'Version': '1', 'Arch': 'amd64'}]),
                                    dict(Class='lang-pkgs', Type='node-pkg', Target='Node.js', Packages=[
                                        dict(Name='npm', Version='11.0.0', FilePath='usr/lib/node_modules/npm/package.json'),
                                        dict(Name='bundled', Version='1.0.0', FilePath='usr/lib/node_modules/npm/node_modules/bundled/package.json')])]),
            'global-npm': dict(ArtifactType='filesystem', ArtifactName='/usr/lib/node_modules', Trivy={'Version': '0.77.0'},
                               Results=[dict(Class='lang-pkgs', Type='node-pkg', Packages=[
                                   dict(Name='npm', Version='11.0.0', FilePath='npm/package.json'),
                                   dict(Name='bundled', Version='1.0.0', FilePath='npm/node_modules/bundled/package.json')])]),
            'component': dict(ArtifactType='filesystem', ArtifactName='/checkout/backend/node_modules', Trivy={'Version': '0.77.0'},
                              Results=[dict(Class='lang-pkgs', Type='node-pkg', Packages=[dict(Name='example', Version='1.0.0', FilePath='example/package.json')])])}

    def refresh_backend_baseline(self):
        inventory = copy.deepcopy(self.evidence['os_package_inventory'])
        self.evidence['backend_os_baseline'] = dict(
            format='homecloud-backend-os-baseline-v1',
            environment_id=self.evidence['environment_id'],
            source_commit=self.evidence['source_commit'],
            github=copy.deepcopy(self.evidence['github']),
            inventory=inventory,
            inventory_sha256=module.backend_inventory_sha256(inventory),
        )

    def test_backend_baseline_missing_or_changed_blocks(self):
        original = copy.deepcopy(self.evidence)
        mutations = [
            lambda e: e.pop('backend_os_baseline'),
            lambda e: e['backend_os_baseline'].update(source_commit='d'*40),
            lambda e: e['backend_os_baseline']['github'].update(run_attempt='2'),
            lambda e: e['backend_os_baseline'].update(inventory_sha256='f'*64),
            lambda e: e['os_package_inventory'].update(stdout='libc\t2\tamd64\tinstalled'),
        ]
        for mutate in mutations:
            value = copy.deepcopy(original)
            mutate(value)
            with self.assertRaises(ValueError):
                module.validate_backend_baseline(value)

    def check(self):
        module.validate(self.evidence, self.reports, self.db, self.now)

    def test_staged_binary_preserves_mode_bytes_and_source(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = Path(directory) / 'source', Path(directory) / 'staged'
            source.write_bytes(b'synthetic-executable-fixture')
            source.chmod(0o751)
            original = source.stat()
            digest = module.stage_executed_binary(source, target)
            self.assertEqual(source.read_bytes(), target.read_bytes())
            self.assertEqual(source.stat().st_mode & 0o777, 0o751)
            self.assertEqual(target.stat().st_mode & 0o777, 0o751)
            self.assertEqual(source.stat().st_mtime_ns, original.st_mtime_ns)
            self.assertEqual(len(digest), 64)
            source.chmod(0o644)
            with self.assertRaisesRegex(ValueError, 'executable mode'):
                module.stage_executed_binary(source, target)

    def test_previous_scanner_report_blocks(self):
        for report_name in self.reports:
            with self.subTest(report=report_name):
                reports = copy.deepcopy(self.reports)
                reports[report_name]['Trivy']['Version'] = '0.76.2'
                with self.assertRaisesRegex(ValueError, 'Unexpected scanner version'):
                    module.validate(self.evidence, reports, self.db, self.now)

    def test_executed_tool_version_failure_blocks(self):
        self.evidence['executed_tools'][0]['version']['exit_code'] = 1
        with self.assertRaisesRegex(ValueError, 'version command failed'):
            self.check()
        self.evidence['executed_tools'][0]['version'].update(exit_code=0, stdout='')
        with self.assertRaisesRegex(ValueError, 'version command failed'):
            self.check()

    def test_wrong_binary_target_or_language_cannot_cover_tool(self):
        tool = self.reports['tools']['Results'][0]
        tool['Target'] = 'unrelated/trivy'
        with self.assertRaisesRegex(ValueError, 'executed tool'):
            self.check()
        tool['Target'] = 'trivy'
        tool['Type'] = 'npm'
        with self.assertRaisesRegex(ValueError, 'executed tool'):
            self.check()

    def test_missing_executed_binary_inventory_blocks(self):
        self.reports['tools']['Results'] = []
        with self.assertRaisesRegex(ValueError, 'executed tool'):
            self.check()

    def test_rootfs_hostname_is_observed_identity(self):
        self.check()
        self.reports['rootfs']['ArtifactName'] = '/'
        with self.assertRaisesRegex(ValueError, 'scope'):
            self.check()

    def test_actual_environment(self):
        self.check()

    def test_host_platform_requires_supported_provider_identity(self):
        evidence = copy.deepcopy(self.evidence)
        evidence['os_release'] = 'ID=ubuntu\nVERSION_ID="24.04"\n'
        evidence['environment_id'] = 'frontend'
        evidence['github'] = dict(runner_environment='github-hosted', runner_os='Linux', runner_arch='X64',
                                  image_os='ubuntu24', image_version='20261018.1.0')
        module.validate_host_platform_identity(evidence)
        for key, value in (('runner_environment', 'self-hosted'), ('runner_os', 'Windows'),
                           ('runner_arch', 'ARM64'), ('image_os', 'ubuntu26'), ('image_version', '')):
            changed = copy.deepcopy(evidence)
            changed['github'][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                module.validate_host_platform_identity(changed)
        evidence['os_release'] = 'ID=debian\nVERSION_ID="12"\n'
        with self.assertRaisesRegex(ValueError, 'does not match'):
            module.validate_host_platform_identity(evidence)

    def test_release_tool_contract_requires_exact_registry_and_bound_closure(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'skopeo-closure.json'
            closure = dict(format='homecloud-skopeo-apt-closure-v2', source_commit='a' * 40,
                           run_id='123', attempt='1', image_os='ubuntu24', image_version='20261018.1.0')
            path.write_text(json.dumps(closure))
            with patch.dict('os.environ', dict(GITHUB_RUN_ID='123', GITHUB_RUN_ATTEMPT='1',
                                               ImageOS='ubuntu24', ImageVersion='20261018.1.0')):
                with patch.object(module.subprocess, 'check_output', return_value='a' * 40 + '\n'):
                    registrations = [dict(id=name, path='/usr/bin/'+name) for name in ('docker', 'gh', 'skopeo')]
                    self.assertEqual(len(module.validate_skopeo_tool_contract('release-images', registrations, str(path))), 64)
                    with self.assertRaisesRegex(ValueError, 'exactly the tools'):
                        module.validate_skopeo_tool_contract('release-images', registrations[:2], str(path))
                    with self.assertRaisesRegex(ValueError, 'complete apt closure'):
                        module.validate_skopeo_tool_contract('release-images', registrations, None)
                    closure['attempt'] = '2'
                    path.write_text(json.dumps(closure))
                    with self.assertRaisesRegex(ValueError, 'source/run/runner'):
                        module.validate_skopeo_tool_contract('release-images', registrations, str(path))
                    closure['attempt'] = '1'
                    path.write_text(json.dumps(closure))
                    skopeo_only = [dict(id='skopeo', path='/usr/bin/skopeo')]
                    self.assertEqual(len(module.validate_skopeo_tool_contract(
                        'skopeo-qualification', skopeo_only, str(path))), 64)
                    for invalid in (skopeo_only + [dict(id='gh', path='/usr/bin/gh')], registrations[:2]):
                        with self.assertRaisesRegex(ValueError, 'exactly the tools'):
                            module.validate_skopeo_tool_contract('skopeo-qualification', invalid, str(path))
                    with self.assertRaisesRegex(ValueError, 'complete apt closure'):
                        module.validate_skopeo_tool_contract('skopeo-qualification', skopeo_only, None)

    def test_release_scan_requires_complete_closure_artifact_binding(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            closure = root / 'skopeo-closure.json'
            summary = root / 'skopeo-closure-summary.json'
            rootfs = root / 'rootfs.json'
            closure_data = dict(format='homecloud-skopeo-apt-closure-v2', source_commit='a'*40, run_id='123', attempt='1',
                                skopeo=dict(sha256='b'*64, path='/usr/bin/skopeo'))
            closure.write_text(json.dumps(closure_data))
            rootfs.write_text('{"Results":[]}')
            summary_data = dict(gate='PASS', evidence_sha256=hashlib.sha256(closure.read_bytes()).hexdigest(),
                                rootfs_report_sha256=hashlib.sha256(rootfs.read_bytes()).hexdigest())
            summary.write_text(json.dumps(summary_data))
            evidence = dict(environment_id='release-images', source_commit='a'*40,
                            github=dict(run_id='123', run_attempt='1'),
                            skopeo_closure_sha256=summary_data['evidence_sha256'],
                            executed_tools=[dict(id=name, sha256='b'*64 if name == 'skopeo' else 'c'*64,
                                                 real_path='/usr/bin/skopeo' if name == 'skopeo' else '/usr/bin/'+name)
                                            for name in ('docker', 'gh', 'skopeo', 'trivy')])
            self.assertEqual(module.validate_skopeo_closure_artifacts(evidence, root)['gate'], 'PASS')
            for invalid in ('missing', 'homecloud-skopeo-apt-closure-v1', 'homecloud-skopeo-apt-closure-v3'):
                invalid_data = dict(closure_data)
                if invalid == 'missing':
                    invalid_data.pop('format')
                else:
                    invalid_data['format'] = invalid
                closure.write_text(json.dumps(invalid_data))
                with self.subTest(format=invalid), self.assertRaisesRegex(
                        ValueError, 'Missing or unsupported skopeo closure artifact format'):
                    module.validate_skopeo_closure_artifacts(evidence, root)
            closure.write_text(json.dumps(closure_data))
            evidence['environment_id'] = 'skopeo-qualification'
            evidence['executed_tools'] = [tool for tool in evidence['executed_tools'] if tool['id'] in ('skopeo', 'trivy')]
            self.assertEqual(module.validate_skopeo_closure_artifacts(evidence, root)['gate'], 'PASS')
            evidence['executed_tools'].append(dict(id='gh', sha256='c'*64, real_path='/usr/bin/gh'))
            with self.assertRaisesRegex(ValueError, 'incomplete executed tool set'):
                module.validate_skopeo_closure_artifacts(evidence, root)
            summary.unlink()
            with self.assertRaisesRegex(ValueError, 'Missing strict'):
                module.validate_skopeo_closure_artifacts(evidence, root)

    def test_skopeo_qualification_is_release_only_before_registry_writes(self):
        root = Path(__file__).parents[2]
        ci = (root / '.github/workflows/ci.yml').read_text()
        release = (root / '.github/workflows/release.yml').read_text()
        self.assertNotIn('  skopeo-qualification:\n', ci)
        gate_start = ci.index('  gate:\n')
        self.assertNotIn('skopeo-qualification', ci[gate_start:])
        images_start = release.index('  images:\n')
        images_end = release.index('  draft:\n', images_start)
        images = release[images_start:images_end]
        self.assertIn('Install checksum-pinned publication tools', images)
        shared = (root / 'scripts/ci/release-publication-environment.sh').read_text()
        self.assertIn('PUBLICATION_TOOLS_STATIC_PASS', shared)
        self.assertIn('scan-environment.sh', shared)
        self.assertIn('release-images-static none', shared)
        scan = images.index('release-publication-environment.sh qualify')
        login = images.index('docker/login-action')
        registry_login = images.index('skopeo login')
        self.assertLess(scan, login)
        self.assertLess(scan, registry_login)
        self.assertIn('Verify same-run qualified archives before registry access', images)

    def test_release_v3_requires_exact_artifact_coverage(self):
        root = Path(__file__).parents[2]
        workflow = (root / '.github/workflows/ci.yml').read_text()

        self.assertNotIn('  base-image-scan:', workflow)

        jobs = set(re.findall(r'^  ([a-z][a-z0-9-]+):$', workflow, re.M))
        self.assertTrue({
            'sec02-provenance', 'configuration', 'image-build',
            'security', 'secrets', 'support-images',
            'policy-coverage', 'gate'
        }.issubset(jobs))

        self.assertIn('component: [backend, frontend]', workflow)
        self.assertIn('role: [postgres, ingress, buildkit]', workflow)

        profile = workflow[
            workflow.index('  policy-coverage:'):
            workflow.index('  gate:')
        ]

        for role in ('backend', 'frontend'):
            self.assertIn('image-scan-' + role, profile)
            self.assertIn('production-binding-' + role, profile)

        for role in ('postgres', 'ingress', 'buildkit'):
            self.assertIn('support-image-' + role, profile)

        self.assertIn('--profile release --contract v3', profile)

        gate = workflow[workflow.index('  gate:'):]
        self.assertIn(
            'needs: [sec02-provenance, configuration, image-build, security, secrets, support-images, policy-coverage]',
            gate
        )
        self.assertIn(
            'scripts/ci/ci-gate.py --profile release-v3',
            gate
        )

        release = (root / '.github/workflows/release.yml').read_text()
        call = release[release.index('  ci:'):release.index('  images:')]
        self.assertIn('qualification_profile: release', call)

    def publication_fixture(self):
        e = copy.deepcopy(self.evidence)
        r = copy.deepcopy(self.reports)

        e['environment_id'] = 'release-images-static'
        e['component'] = 'none'
        e['component_target'] = None
        e['tools'] = {}

        e['github']['sha'] = e['source_commit']
        e['github']['job'] = 'images'

        e['runner_minimization']['github'] = copy.deepcopy(
            e['github']
        )

        for key in (
                'global_npm_root',
                'global_npm_inventory',
                'global_npm_manifests'):
            e.pop(key)

        e.pop('backend_os_baseline', None)

        e['publication_minimization'] = {
            'format': module.publication_module().FORMAT,
            'source_commit': e['source_commit'],
            'github': copy.deepcopy(e['github']),
            'status': 'REMOVED_BEFORE_WORKLOAD',
            'absent_after': True,
            'rootfs_scope_changed': False,
            'provider_runtime_changed': False,
            'removed_roots': [
                '/usr/local/lib/node_modules',
            ],
            'provider_npm_manifests': {
                '/opt/runner-cache/externals/node24/lib/node_modules/npm/package.json':
                    'a' * 64
            },
        }

        e['executed_tools'] = []
        r['tools']['Results'] = []

        for name in ('docker', 'gh', 'skopeo', 'trivy'):
            e['executed_tools'].append(dict(
                id=name,
                version=dict(exit_code=0, stdout='fixture'),
            ))

            r['tools']['Results'].append(dict(
                Class='lang-pkgs',
                Type='gobinary',
                Target=name,
                Packages=[dict(Name='fixture', Version='1.0')],
            ))

        r.pop('global-npm')
        r.pop('component')

        provider_root = (
            'opt/runner-cache/externals/node24/lib/node_modules/'
        )

        node_result = next(
            result for result in r['rootfs']['Results']
            if result.get('Type') == 'node-pkg'
        )

        node_result['Packages'] = [
            dict(
                Name='npm',
                Version='11.19.1',
                FilePath=provider_root + 'npm/package.json',
            ),
            dict(
                Name='corepack',
                Version='0.36.0',
                FilePath=provider_root + 'corepack/package.json',
            ),
            dict(
                Name='tar',
                Version='7.5.22',
                FilePath=provider_root
                    + 'npm/node_modules/tar/package.json',
            ),
            dict(
                Name='typescript',
                Version='7.0.2',
                FilePath='opt/hostedtoolcache/CodeQL/example/'
                    'node_modules/typescript/package.json',
            ),
        ]

        return e, r

    def test_static_publication_without_npm(self):
        e, r = self.publication_fixture()
        module.validate(e, r, self.db, self.now)

    def publication_node_packages(self, reports):
        return next(
            result['Packages']
            for result in reports['rootfs']['Results']
            if result.get('Type') == 'node-pkg'
        )

    def test_static_publication_rejects_remaining_global_packages(self):
        for name, path in (
            (
                'npm',
                'usr/local/lib/node_modules/npm/package.json',
            ),
            (
                'typescript',
                'usr/local/lib/node_modules/typescript/package.json',
            ),
            (
                'tar',
                'opt/hostedtoolcache/node/24.21.0/x64/lib/'
                'node_modules/npm/node_modules/tar/package.json',
            ),
            (
                'npm',
                'usr/local/n/versions/node/22.23.5/lib/'
                'node_modules/npm/package.json',
            ),
            (
                'npm',
                'usr/lib/node_modules/npm/package.json',
            ),
            (
                'npm',
                'home/runner/.nvm/versions/node/v24.22.3/'
                'lib/node_modules/npm/package.json',
            ),
            (
                'corepack',
                'opt/unexpected/corepack/package.json',
            ),
            (
                'npx',
                'opt/unexpected/npx/package.json',
            ),
        ):
            e, r = self.publication_fixture()

            self.publication_node_packages(r).append(dict(
                Name=name,
                Version='1.0.0',
                FilePath=path,
            ))

            with self.subTest(path=path):
                with self.assertRaises(ValueError):
                    module.validate(e, r, self.db, self.now)

    def test_static_publication_rejects_missing_provider_npm(self):
        e, r = self.publication_fixture()

        packages = self.publication_node_packages(r)
        packages[:] = [
            package for package in packages
            if package['Name'] != 'npm'
        ]

        with self.assertRaises(ValueError):
            module.validate(e, r, self.db, self.now)

    def test_static_publication_rejects_missing_node_inventory(self):
        e, r = self.publication_fixture()

        r['rootfs']['Results'] = [
            result for result in r['rootfs']['Results']
            if result.get('Type') != 'node-pkg'
        ]

        with self.assertRaises(ValueError):
            module.validate(e, r, self.db, self.now)

    def test_static_publication_rejects_unknown_provider_npm(self):
        e, r = self.publication_fixture()

        self.publication_node_packages(r).append(dict(
            Name='npm',
            Version='10.8.2',
            FilePath='opt/runner-cache/externals/node20/lib/'
                     'node_modules/npm/package.json',
        ))

        with self.assertRaises(ValueError):
            module.validate(e, r, self.db, self.now)

    def test_static_publication_rejects_duplicate_provider_npm(self):
        e, r = self.publication_fixture()

        packages = self.publication_node_packages(r)
        npm = next(
            package for package in packages
            if package['Name'] == 'npm'
        )

        packages.append(copy.deepcopy(npm))

        with self.assertRaises(ValueError):
            module.validate(e, r, self.db, self.now)

    def test_static_publication_rejects_invalid_package_paths(self):
        for path in (
            None,
            '',
            '../npm/package.json',
            'opt/runner-cache/../npm/package.json',
            '//opt/runner-cache/npm/package.json',
        ):
            e, r = self.publication_fixture()

            self.publication_node_packages(r).append(dict(
                Name='fixture',
                Version='1.0.0',
                FilePath=path,
            ))

            with self.subTest(path=path):
                with self.assertRaises(ValueError):
                    module.validate(e, r, self.db, self.now)

    def test_static_publication_accepts_absolute_report_paths(self):
        e, r = self.publication_fixture()

        for package in self.publication_node_packages(r):
            package['FilePath'] = '/' + package['FilePath']

        module.validate(e, r, self.db, self.now)

    def test_static_publication_requires_bound_removal(self):
        mutations = [
            lambda e: e.pop('publication_minimization'),
            lambda e: e['publication_minimization'].update(
                absent_after=False
            ),
            lambda e: e['publication_minimization'].update(
                source_commit='f' * 40
            ),
            lambda e: e['publication_minimization']['github'].update(
                run_attempt='2'
            ),
            lambda e: e.update(
                component='backend'
            ),
            lambda e: e.update(
                global_npm_root={'stdout': '/unexpected'}
            ),
            lambda e: e['executed_tools'].pop(),
        ]

        for mutate in mutations:
            e, r = self.publication_fixture()
            mutate(e)

            with self.assertRaises(ValueError):
                module.validate(e, r, self.db, self.now)

    def test_static_publication_cannot_hide_rootfs(self):
        for path in (
                '/usr',
                '/usr/local/lib/node_modules',
                '/opt',
                '/opt/runner-cache/externals',
                '/opt/runner-cache/externals/node24'):
            e, r = self.publication_fixture()
            e['rootfs_excluded_dirs'].append(path)

            with self.subTest(path=path):
                with self.assertRaises(ValueError):
                    module.validate(e, r, self.db, self.now)

    def test_other_environments_still_require_npm(self):
        self.evidence.pop('global_npm_inventory')

        with self.assertRaises((ValueError, KeyError)):
            self.check()

    def test_static_publication_rejects_extra_reports(self):
        e, r = self.publication_fixture()
        r['global-npm'] = self.reports['global-npm']

        with self.assertRaises(ValueError):
            module.validate(e, r, self.db, self.now)

    def test_release_uses_minimized_publication_contract(self):
        root = Path(__file__).parents[2]

        release = (
            root / '.github/workflows/release.yml'
        ).read_text()

        images = release.split(
            '  images:', 1
        )[1].split('  draft:', 1)[0]

        self.assertNotIn('install-npm.py', images)
        self.assertNotIn('actions/setup-node', images)

        shared = (root / 'scripts/ci/release-publication-environment.sh').read_text()
        self.assertIn('minimize-publication.py remove', shared)
        self.assertIn('scan-environment.sh', shared)
        self.assertLess(
            images.index('release-publication-environment.sh minimize'),
            images.index('release-publication-environment.sh qualify'),
        )

        self.assertLess(
            images.index('publication-check release-environment'),
            images.index('docker/login-action'),
        )

    def test_checkout_exclusion_mandatory(self):
        self.evidence['rootfs_excluded_dirs'] = ['/proc']
        with self.assertRaisesRegex(ValueError, 'Checkout'):
            self.check()

    def test_image_report_cannot_substitute_environment(self):
        self.reports['rootfs']['ArtifactType'] = 'container_image'
        with self.assertRaisesRegex(ValueError, 'scope'):
            self.check()

    def test_target_binding(self):
        self.reports['component']['ArtifactName'] = '/checkout'
        with self.assertRaisesRegex(ValueError, 'scope'):
            self.check()

    def test_missing_component_inventory_blocks(self):
        self.reports['component']['Results'][0]['Packages'] = []
        with self.assertRaisesRegex(ValueError, 'absent|inventory'):
            self.check()

    def test_stale_database_blocks(self):
        self.db['UpdatedAt'] = (self.now - timedelta(days=2)).isoformat()
        with self.assertRaisesRegex(ValueError, 'Stale'):
            self.check()

    def test_mismatched_platform_blocks(self):
        self.evidence['platform'] = 'darwin/arm64'
        with self.assertRaisesRegex(ValueError, 'Linux'):
            self.check()

    def test_java_inventory_requires_fresh_identification_db(self):
        self.reports['rootfs']['Results'].append(dict(Class='lang-pkgs', Type='jar', Packages=[{'Name': 'jar'}]))
        with self.assertRaisesRegex(ValueError, 'Java'):
            self.check()
        java = dict(Version=1, UpdatedAt=(self.now - timedelta(days=3)).isoformat(),
                    DownloadedAt=self.now.isoformat(), NextUpdate=(self.now + timedelta(days=1)).isoformat())
        module.validate(self.evidence, self.reports, self.db, self.now, java)
        java['NextUpdate'] = (self.now - timedelta(minutes=1)).isoformat()
        with self.assertRaisesRegex(ValueError, 'Java'):
            module.validate(self.evidence, self.reports, self.db, self.now, java)

    def test_missing_installed_os_package_blocks(self):
        self.evidence['os_package_inventory']['stdout'] += '\nlibmissing\t2\tamd64\tinstalled'
        with self.assertRaisesRegex(ValueError, 'Installed OS package absent'):
            self.check()

    def test_os_versions_reconstruct_epoch_release(self):
        self.evidence['os_package_inventory']['stdout'] = 'libc:amd64\t2:1.2.3-4+deb12u1\tamd64\tinstalled'
        self.reports['rootfs']['Results'][0]['Packages'][0].update(Version='1.2.3', Epoch=2, Release='4+deb12u1')
        self.refresh_backend_baseline()
        self.check()
        self.evidence['os_package_inventory']['stdout'] = 'libc\t0:1.2.3-4+deb12u1\tamd64\tinstalled'
        self.reports['rootfs']['Results'][0]['Packages'][0]['Epoch'] = 0
        self.refresh_backend_baseline()
        self.check()

    def test_successful_npm_optional_empty_slots_are_not_installed(self):
        inventory = dict(exit_code=0, stdout=json.dumps({'dependencies': {
            'installed': {'version': '1', 'dependencies': {'optional': {}}}}}))
        self.assertEqual(module.inventory_graph(inventory), {('installed', '1')})
        inventory['stdout'] = json.dumps({'dependencies': {'bad': {'resolved': 'https://example.test'}}})
        with self.assertRaisesRegex(ValueError, 'Incomplete'):
            module.inventory_graph(inventory)
        inventory['stdout'] = json.dumps({'dependencies': {'bad': {'missing': True}}})
        with self.assertRaisesRegex(ValueError, 'Incomplete'):
            module.inventory_graph(inventory)

    def test_npm_alias_matches_manifest_canonical_identity(self):
        manifests = [dict(name='canonical', version='1', path='/usr/lib/node_modules/alias/package.json')]
        graph = dict(exit_code=0, stdout=json.dumps({'dependencies': {'alias': {'version': '1'}}}))
        report = dict(Results=[dict(Class='lang-pkgs', Type='node-pkg', Target='Node.js', Packages=[dict(Name='canonical', Version='1', FilePath='usr/lib/node_modules/alias/package.json')])])
        module.validate_installed(report, manifests, graph, '/')
        report['Results'][0]['Packages'][0]['Name'] = 'alias'
        with self.assertRaisesRegex(ValueError, 'absent'):
            module.validate_installed(report, manifests, graph, '/')

    def test_global_inventory_command_failure_blocks(self):
        self.evidence['global_npm_inventory']['exit_code'] = 1
        with self.assertRaisesRegex(ValueError, 'command failed'):
            self.check()

    def test_lockfile_only_report_cannot_cover_installed_manifest(self):
        self.reports['component']['Results'][0]['Packages'][0]['FilePath'] = 'package-lock.json'
        with self.assertRaisesRegex(ValueError, 'absent'):
            self.check()

    def test_bundled_npm_package_omission_blocks(self):
        self.reports['rootfs']['Results'][1]['Packages'].pop()
        with self.assertRaisesRegex(ValueError, 'bundled'):
            self.check()

    def test_npm_graph_must_match_installed_manifests(self):
        self.evidence['component_npm_inventory']['stdout'] = json.dumps({'dependencies': {'missing': {'version': '9.0.0'}}})
        with self.assertRaisesRegex(ValueError, 'cover npm graph'):
            self.check()

    def test_manifest_traversal_ignores_external_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            modules = root / 'node_modules'
            modules.mkdir()
            package = modules / 'safe'
            package.mkdir()
            (package / 'package.json').write_text(json.dumps(dict(name='safe', version='1')))
            (modules / 'outside').symlink_to('/checkout/scripts')
            (package / 'node_modules').symlink_to('/checkout/scripts')
            self.assertEqual(module.installed_manifests(modules, '/checkout'),
                             [dict(name='safe', version='1', path=str((package / 'package.json').resolve()))])
            with self.assertRaisesRegex(ValueError, 'outside checkout'):
                module.installed_manifests('/checkout/node_modules', '/checkout')

    def test_scope_rejects_checkout_or_symlink_component(self):
        with self.assertRaises(ValueError):
            module.scopes('/', 'none')
        with self.assertRaises(ValueError):
            module.scopes('/checkout', '../scripts')
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'backend').symlink_to('/tmp')
            with self.assertRaises(ValueError):
                module.scopes(directory, 'backend')


if __name__ == '__main__':
    unittest.main()
