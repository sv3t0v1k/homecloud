#!/usr/bin/env python3
"""Negative tests for release identity, dirty source and audit fail-closed policy."""
import contextlib
import copy
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
import sys
from unittest.mock import patch


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


sys.path.insert(0, str(Path(__file__).parent))
r = load('release', 'release.py')
a = load('audit', 'audit-gate.py')


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        original = r.ROOT
        r.ROOT = self.root
        self.addCleanup(setattr, r, 'ROOT', original)
        self.git('init', '-q')
        self.git('config', 'user.email', 'fixture@example.invalid')
        self.git('config', 'user.name', 'Fixture')
        (self.root/'fixture').write_text('source')
        self.git('add', 'fixture')
        self.git('commit', '-qm', 'Тестовый исходник')
        self.commit = self.git('rev-parse', 'HEAD')
        self.git('tag', '-a', 'v0.9.1-beta.1', '-m', 'Тестовая аннотация')

    def git(self, *args):
        return subprocess.check_output(['git', *args], cwd=self.root, text=True).strip()

    def test_approved_annotated_tag(self):
        r.verify_tag('v0.9.1-beta.1', self.commit)

    def test_release_publication_tools_are_strictly_scanned_before_registry_writes(self):
        root = Path(__file__).parents[2]
        text = (root / '.github/workflows/release.yml').read_text()
        script = (root / 'scripts/ci/release-publication-environment.sh').read_text()
        prepare = text.index('release-publication-environment.sh install')
        scan = text.index('release-publication-environment.sh qualify', prepare)
        verified = text.index('publication-check release-environment', scan)
        login = text.index('docker/login-action', verified)
        publish = text.index('Publish the qualified archives without rebuilding')
        self.assertLess(prepare, scan)
        self.assertLess(scan, verified)
        self.assertLess(verified, login)
        self.assertLess(login, publish)
        self.assertIn('sha256sum --check', script)
        self.assertIn('GOSUMDB=sum.golang.org', script)
        self.assertIn('CGO_ENABLED=0', script)
        self.assertIn('readelf -lW', script)
        self.assertIn('readelf -dW', script)
        self.assertIn('release-images-static none', script)
        self.assertIn('postscan_real_sha256', script)
        self.assertIn('postscan_staged_sha256', script)
        self.assertLess(script.index('scripts/ci/scan-environment.sh'),
                        script.index('PUBLICATION_TOOLS_STATIC_PASS'))

    def test_static_tools_and_draft_gh_custody(self):
        text = (Path(__file__).parents[2] / '.github/workflows/release.yml').read_text()
        images, draft = text.split('\n  images:\n')[1].split('\n  draft:\n')
        shared = (Path(__file__).with_name('release-publication-environment.sh')).read_text()
        self.assertIn('docker-29.10.2.tgz', shared)
        self.assertIn('scripts/ci/build-publication-go-tools.sh', shared)
        self.assertNotIn('scripts/ci/install-trivy.sh', shared)
        self.assertIn('for tool in docker gh skopeo trivy; do', shared)
        verified = images.index('release-publication-environment.sh qualify')
        provenance = images.index('Проверить происхождение support-образов до публикации')
        transfer = images.index('name: Transfer the qualified gh to the signing job')
        login = images.index('docker/login-action')
        self.assertLess(verified, provenance)
        self.assertLess(provenance, transfer)
        self.assertLess(transfer, login)
        self.assertIn('path: release-environment/executed-tools/gh', images)
        self.assertIn('qualified_gh_id: ${{ steps.qualified_gh.outputs.artifact-id }}', images)
        self.assertIn('qualified_gh_digest: ${{ steps.qualified_gh.outputs.artifact-digest }}', images)
        self.assertIn('qualified_gh_sha256: ${{ steps.publication_tools.outputs.gh_sha256 }}', images)
        self.assertLess(draft.index('publication-gh.py'), draft.index('Sign release lock'))
        self.assertIn('actions: read', draft)
        self.assertIn('QUALIFIED_GH_ID: ${{ needs.images.outputs.qualified_gh_id }}', draft)
        self.assertIn('QUALIFIED_GH_DIGEST: ${{ needs.images.outputs.qualified_gh_digest }}', draft)
        self.assertIn('QUALIFIED_GH_SHA256: ${{ needs.images.outputs.qualified_gh_sha256 }}', draft)
        self.assertIn('sha256sum --check', draft)
        self.assertIn('"$qualified_gh" api ', draft)
        self.assertIn('"$qualified_gh" release create ', draft)
        self.assertNotIn('\n          gh release create ', draft)

    def test_tagless_workflow_shares_actual_release_environment_without_write_permissions(self):
        root = Path(__file__).parents[2]
        workflows = root / '.github/workflows'
        release = (workflows / 'release.yml').read_text()
        preflight = (workflows / 'publication-tools-preflight.yml').read_text()
        script = 'bash scripts/ci/release-publication-environment.sh'
        calls = [f'{script} {phase}' for phase in ('minimize', 'install', 'qualify')]
        for workflow in (release.split('\n  images:\n')[1].split('\n  draft:\n')[0], preflight):
            self.assertIn('runs-on: ubuntu-24.04', workflow)
            self.assertIn('timeout-minutes: 85', workflow)
            self.assertEqual([line.split('run: ', 1)[1] for line in workflow.splitlines()
                              if 'run: ' + script in line], calls)
        self.assertIn("branches: ['квалификация-публикации']", preflight)
        self.assertIn('test "$GITHUB_REF" = refs/heads/квалификация-публикации', preflight)
        self.assertIn('test "$GITHUB_REF_PROTECTED" = true', preflight)
        self.assertIn('test "$GITHUB_SHA" = "$REQUESTED_SHA"', preflight)
        self.assertIn('ref: ${{ github.sha }}', preflight)
        self.assertIn('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"', preflight)
        self.assertIn('persist-credentials: false', preflight)
        self.assertIn('\npermissions:\n  contents: read\nconcurrency:', preflight)
        self.assertEqual(preflight.count('permissions:'), 1)
        for keyword in ('environment:', 'secrets.', 'packages:', 'id-token:', 'attestations:',
                        'continue-on-error:', 'docker/login-action', 'verify-tag', 'release create',
                        'release.yml', 'skopeo copy', 'sign-lock'):
            self.assertNotIn(keyword, preflight)
        self.assertIn('publication-check release-environment', preflight)
        self.assertLess(preflight.index(calls[-1]), preflight.index('publication-check release-environment'))
        self.assertIn('if: always()', preflight)
        self.assertIn('name: publication-tools-preflight-${{ github.run_attempt }}', preflight)

    def test_qualified_draft_gh_accepts_only_exact_binary_from_same_run(self):
        import hashlib
        import zipfile
        verifier = load('publication_gh', 'publication-gh.py')
        good = b'qualified gh fixture'
        raw = io.BytesIO()
        with zipfile.ZipFile(raw, 'w') as archive:
            archive.writestr('gh', good)
        data = raw.getvalue()
        digest = hashlib.sha256(data).hexdigest()
        binary_digest = hashlib.sha256(good).hexdigest()
        ctx = verifier.Context(123, digest, binary_digest, 456, 2, 'a' * 40)
        metadata = {
            'id': 123, 'name': 'release-draft-gh-2',
            'expired': False, 'digest': f'sha256:{digest}',
            'size_in_bytes': len(data),
            'workflow_run': {
                'id': 456, 'head_sha': 'a' * 40, 'head_branch': 'main',
                'repository_id': 1361208027, 'head_repository_id': 1361208027,
            },
        }
        self.assertEqual(verifier.validate_artifact(metadata, ctx), len(data))
        self.assertEqual(verifier.verify_gh_zip(data, ctx), good)
        for key, value in (('id', 333), ('name', 'release-draft-gh-1'),
                           ('expired', True), ('size_in_bytes', 0),
                           ('digest', 'sha256:' + 'b' * 64)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                verifier.validate_artifact(dict(metadata, **{key: value}), ctx)
        for key, value in (('id', 333), ('head_sha', 'b' * 40),
                           ('head_branch', 'other'), ('head_repository_id', 4)):
            with self.subTest(origin=key), self.assertRaises(ValueError):
                wrong = dict(metadata['workflow_run'], **{key: value})
                verifier.validate_artifact(dict(metadata, workflow_run=wrong), ctx)
        with self.assertRaisesRegex(ValueError, 'Archive digest'):
            verifier.verify_gh_zip(data + b'changed', ctx)
        with self.assertRaisesRegex(ValueError, 'Binary digest'):
            verifier.verify_gh_zip(data, ctx._replace(binary_sha256='b' * 64))
        for filename, mode in (('subfolder/gh', 0o100755), ('gh', 0o120777),
                               ('README', 0o100644)):
            with self.subTest(filename=filename, mode=mode), self.assertRaises(ValueError):
                fixture = io.BytesIO()
                entry = zipfile.ZipInfo(filename)
                entry.create_system = 3
                entry.external_attr = mode << 16
                with zipfile.ZipFile(fixture, 'w') as archive:
                    archive.writestr(entry, good)
                payload = fixture.getvalue()
                verifier.verify_gh_zip(payload, ctx._replace(archive_sha256=hashlib.sha256(payload).hexdigest()))

    def test_qualified_draft_gh_redirect_does_not_forward_token(self):
        import hashlib
        from urllib.error import HTTPError
        import zipfile
        verifier = load('publication_gh', 'publication-gh.py')
        binary = b'qualified gh fixture'
        raw = io.BytesIO()
        with zipfile.ZipFile(raw, 'w') as archive:
            archive.writestr('gh', binary)
        payload = raw.getvalue()
        ctx = verifier.Context(123, hashlib.sha256(payload).hexdigest(),
                               hashlib.sha256(binary).hexdigest(), 456, 2, 'a' * 40)
        metadata = {
            'id': 123, 'name': 'release-draft-gh-2', 'expired': False,
            'digest': f'sha256:{ctx.archive_sha256}', 'size_in_bytes': len(payload),
            'workflow_run': {
                'id': 456, 'head_sha': 'a' * 40, 'head_branch': 'main',
                'repository_id': 1361208027, 'head_repository_id': 1361208027,
            },
        }
        def check(location, allowed):
            calls = []
            def open_request(request, timeout):
                calls.append(request)
                if len(calls) == 1:
                    return io.BytesIO(json.dumps(metadata).encode())
                if len(calls) == 2:
                    raise HTTPError(request.full_url, 302, 'Found',
                                    {'Location': location}, io.BytesIO())
                return io.BytesIO(payload)
            class Client:
                open = staticmethod(open_request)
            with patch.object(verifier, 'build_opener', return_value=Client()):
                if allowed:
                    self.assertEqual(verifier.read_artifact(ctx, 'fixture'), binary)
                else:
                    with self.assertRaisesRegex(ValueError, 'Untrusted'):
                        verifier.read_artifact(ctx, 'fixture')
            self.assertEqual(len(calls), 3 if allowed else 2)
            for request in calls[:2]:
                self.assertEqual(request.host, 'api.github.com')
                self.assertEqual(request.get_header('Authorization'), 'Bearer fixture')
            if allowed:
                self.assertIsNone(calls[2].get_header('Authorization'))
        check('https://fixture.blob.core.windows.net/gh.zip?fixture', True)
        check('http://fixture.blob.core.windows.net/gh.zip', False)
        check('https://example.invalid/gh.zip', False)

    def test_app_alpine_security_upgrades_require_floors_not_disappearing_exact_revisions(self):
        import re
        checkout = Path(__file__).resolve().parents[2]
        base = {'busybox', 'busybox-binsh', 'ssl_client', 'libcrypto3', 'libssl3'}
        node = base | {'musl', 'musl-utils', 'zlib'}
        nginx = base | {'brotli-libs', 'curl', 'libcurl', 'libx11', 'libexpat',
                        'libxslt', 'pcre2', 'tiff'}
        for component, names in (('backend', [node]), ('frontend', [node, nginx])):
            dockerfile = (checkout / component / 'Dockerfile').read_text()
            blocks = re.findall(r'^RUN (?:[^\n]*\\\n)*[^\n]*', dockerfile, re.MULTILINE)
            updates = [run for run in blocks if 'apk add --no-cache --upgrade' in run]
            self.assertEqual(len(updates), len(names), component)
            for update, expected in zip(updates, names):
                match = re.findall(r"'([-a-z0-9_]+)>=([a-z0-9+_.-]+)'", update)
                self.assertEqual(len(match), len(expected))
                self.assertEqual({p for p, _ in match}, expected)
                self.assertIn('apk add --no-cache --upgrade "$@"', update)
                self.assertIn('apk info --exists "$@"', update)
                self.assertLess(update.index('apk add --no-cache --upgrade "$@"'),
                                update.index('apk info --exists "$@"'))
                self.assertIn('apk info -v', update)
                for unsafe in ('--allow-untrusted', '--force', '--repositories-file',
                               '--check-certificate=no', '|| true'):
                    self.assertNotIn(unsafe, update)

    def support_fixture(self):
        raw = {
            role: json.dumps({
                'schemaVersion': 2,
                'fixture': role,
            }).encode()
            for role in ('postgres', 'ingress', 'buildkit')
        }
        references = {
            role: 'registry.example/owner/' + role
                + ':fixture@sha256:'
                + r.hashlib.sha256(data).hexdigest()
            for role, data in raw.items()
        }
        qualification = self.qualification()

        for role, group in (
            ('postgres', 'runtime'),
            ('ingress', 'runtime'),
            ('buildkit', 'build'),
        ):
            qualification[group][role]['platform_digest'] = (
                references[role].split('@')[1]
            )

        return qualification, references, raw

    def test_exact_support_registry_manifests(self):
        qualified, references, raw = self.support_fixture()

        def inspect(command, timeout):
            self.assertEqual(
                command[:5],
                ['skopeo', 'inspect', '--raw',
                 '--authfile', 'fixture-auth.json'],
            )
            self.assertEqual(timeout, 90)

            role = command[-1].split('/')[-1].split('@')[0]

            self.assertEqual(
                command[-1],
                'docker://registry.example/owner/' + role + '@'
                + references[role].split('@')[1]
            )

            return raw[role]

        with patch.object(
            r.subprocess, 'check_output', side_effect=inspect
        ) as verifier:
            r.verify_support_manifests(
                qualified, references, 'fixture-auth.json'
            )
            self.assertEqual(verifier.call_count, 3)

    def test_support_registry_digest_substitution_refused(self):
        qualified, references, _ = self.support_fixture()

        with patch.object(
            r.subprocess, 'check_output',
            return_value=b'different registry manifest'
        ):
            with self.assertRaisesRegex(
                ValueError, 'registry support manifest digest mismatch'
            ):
                r.verify_support_manifests(
                    qualified, references, 'fixture-auth.json'
                )

    def test_support_qualification_digest_mismatch_refused(self):
        qualified, references, _ = self.support_fixture()

        qualified['runtime']['postgres']['platform_digest'] = (
            'sha256:' + 'f' * 64
        )

        with patch.object(
            r.subprocess, 'check_output'
        ) as verifier:
            with self.assertRaisesRegex(
                ValueError, 'support qualification digest mismatch'
            ):
                r.verify_support_manifests(
                    qualified, references, 'fixture-auth.json'
                )
            verifier.assert_not_called()

    def test_support_registry_failure_is_not_ignored(self):
        qualified, references, _ = self.support_fixture()

        with patch.object(
            r.subprocess, 'check_output',
            side_effect=subprocess.CalledProcessError(1, 'skopeo')
        ):
            with self.assertRaises(subprocess.CalledProcessError):
                r.verify_support_manifests(
                    qualified, references, 'fixture-auth.json'
                )


    def test_apt_update_pipeline_propagates_failure(self):
        result = subprocess.run(['bash', '-eo', 'pipefail', '-c', 'false | tee /dev/null'], check=False)
        self.assertNotEqual(result.returncode, 0)

    def test_lightweight_tag_blocked(self):
        self.git('tag', 'v0.9.1-beta.2')
        with self.assertRaises(ValueError):
            r.verify_tag('v0.9.1-beta.2', self.commit)

    def test_wrong_commit_blocked(self):
        with self.assertRaises(ValueError):
            r.verify_tag('v0.9.1-beta.1', 'a'*40)

    def test_dirty_checkout_blocked(self):
        (self.root/'fixture').write_text('changed')
        with self.assertRaises(ValueError):
            r.verify_tag('v0.9.1-beta.1', self.commit)

    def test_invalid_semver_and_shell_input_blocked(self):
        for tag in ('v0.09.1-beta.1', 'v0.9.1-beta.0', 'v0.9.1-beta.1;false'):
            with self.assertRaises(ValueError):
                r.verify_tag(tag, self.commit)

    def test_wellformed_unknown_tag_blocked(self):
        # Финальный тег разрешён форматом (versions.ts принимает стабильные
        # версии), но обязан существовать как annotated tag — git отказывает.
        with self.assertRaises(subprocess.CalledProcessError):
            r.verify_tag('v1.0.0', self.commit)

    def qualification(self):
        def image(role):
            return dict(role=role, source_commit=self.commit, platform='linux/amd64',
                        binding='ARCHIVE_MANIFEST_CONFIG_SCAN_VERIFIED', gate='PASS', findings={},
                        **{key:'sha256:'+'b'*64 for key in ('archive_sha256','platform_digest','config_digest','scan_sha256')})
        return dict(format='homecloud-production-qualification-v2', qualification_profile='release', source_commit=self.commit,
                    ci=dict(run_id='1',attempt='1'),
                    status='PASS', coverage='COVERED', policy='OWNER_APPROVED_NO_CVE_EXCEPTIONS',
                    production='NO_GO', errors=[], runtime={role:image(role) for role in r.RUNTIME},
                    build={role:image(role) for role in r.BUILD},
                    environments={role:dict(source_commit=self.commit,gate='PASS',
                                            runner_policy='GITHUB_HOSTED_BACKEND_UNCHANGED_OS' if role in ('backend', 'pr-fast-backend') else 'GITHUB_HOSTED_PLATFORM_ASSURANCE',
                                            scans={'rootfs':dict(gate='PLATFORM_ASSURANCE',findings={'HIGH':1},
                                                                  risk_domain='github-hosted-runner-platform',
                                                                  raw_findings_retained=True,
                                                                  **({'backend_os_baseline_sha256':'a'*64}
                                                                     if role in ('backend', 'pr-fast-backend') else {})),
                                                  'global-npm':dict(gate='PASS',findings={}),
                                                  'tools':dict(gate='PASS',findings={}),
                                                  **({'component':dict(gate='PASS',findings={})} if role in ('backend','pr-fast-backend','frontend','security-backend','security-frontend') else {})})
                                            for role in r.ENVIRONMENTS},
                    raw_bases={role:dict(gate='DIAGNOSTIC') for role in ('node','nginx','postgres','node-ci')})

    def manifest(self):
        value = dict(format='homecloud-ci-candidate-v1', repository='owner/homecloud',
                     tag='v0.9.1-beta.1', tag_object='c'*40, commit=self.commit,
                     ci=dict(status='success', run_id='1', attempt='1', url='https://github.com/owner/homecloud/actions/runs/1'),
                     schema_migrations=['Migration520'],
                     source_files={**{name:'b'*64 for name in r.SOURCE_PATHS}, 'backend/src/migrations/520-Fixture.ts':'b'*64},
                     base_images={role:'docker.io/library/'+role+':fixture@sha256:'+'a'*64 for role in ('node','nginx','postgres')},
                     deployment_status='NOT_DEPLOYED', production_qualification=self.qualification(), images={role:dict(repository='ghcr.io/owner/homecloud/'+role,
                     digest='sha256:'+'a'*64, revision=self.commit, version='v0.9.1-beta.1', platform='linux/amd64',
                     provenance_verification=dict(index_digest='sha256:'+'a'*64,platform_digest='sha256:'+'b'*64,
                         statement_digest='sha256:'+'c'*64,commit=self.commit,version='v0.9.1-beta.1',
                         repository='ghcr.io/owner/homecloud/'+role,
                         verified='DIGEST_SUBJECT_VCS_DOCKERFILE_ARGS_BASE_MATERIALS',signature='UNSIGNED'))
                     for role in ('backend', 'frontend')})
        value['manifest_sha256'] = r.identity(value)
        return value

    def test_qualification_fails_closed(self):
        original = self.qualification()
        mutations = [lambda q:q.update(status='BLOCKED'), lambda q:q.update(coverage='INCOMPLETE'),
                     lambda q:q.update(qualification_profile='pull-request'),
                     lambda q:q.pop('qualification_profile'), lambda q:q.update(format='homecloud-production-qualification-v1'),
                     lambda q:q.pop('ci'),
                     lambda q:q.update(source_commit='d'*40), lambda q:q['runtime'].pop('postgres'),
                     lambda q:q['build'].pop('buildkit'), lambda q:q['environments'].pop('secrets'),
                     lambda q:q['raw_bases'].pop('postgres'), lambda q:q.update(errors=['missing evidence']),
                     lambda q:q['runtime']['backend'].update(gate='BLOCKED'),
                     lambda q:q['runtime']['backend'].update(findings={'HIGH':1}),
                     lambda q:q['environments']['backend']['scans']['rootfs'].pop('backend_os_baseline_sha256'),
                     lambda q:q['environments']['backend']['scans']['rootfs'].update(backend_os_baseline_sha256='invalid'),
                     lambda q:q['environments']['backend']['scans']['component'].update(findings={'CRITICAL':1}),
                     lambda q:q['environments']['backend'].update(runner_policy='PINNED_CONTAINER_STRICT'),
                     lambda q:q['environments']['frontend']['scans']['global-npm'].update(gate='BLOCKED',findings={'HIGH':1}),
                     lambda q:q['environments']['frontend']['scans']['tools'].update(gate='BLOCKED',findings={'CRITICAL':1}),
                     lambda q:q['environments']['frontend']['scans']['rootfs'].update(raw_findings_retained=False),
                     lambda q:q['environments']['frontend'].update(runner_policy='PINNED_CONTAINER_STRICT')]
        for mutate in mutations:
            value=copy.deepcopy(original)
            mutate(value)
            with self.subTest(value=value), self.assertRaises((ValueError,KeyError)):
                r.qualification(value,self.commit)

    def test_published_platform_must_equal_qualified_platform(self):
        value=self.manifest()
        value['images']['backend']['provenance_verification']['platform_digest']='sha256:'+'f'*64
        value['manifest_sha256']=r.identity(value)
        with self.assertRaisesRegex(ValueError,'published/qualified'):
            r.shape(value)

    def test_qualified_archive_substitution_fails_before_publication(self):
        from types import SimpleNamespace
        qualified=self.root/'qualified.json'
        qualified.write_text(json.dumps(self.qualification()))
        proof=self.root/'proof.json'
        proof_value=dict(index_digest='sha256:'+'a'*64, platform_digest='sha256:'+'b'*64,
                         format='homecloud-provenance-dry-run-v1',status='OFFLINE_OCI_VERIFIED',
                         ghcr_state='NOT_PUBLISHED_NOT_TESTED',commit=self.commit,repository='fixture',
                         version='v0.9.1-beta.1',platform='linux/amd64',statement_digest='sha256:'+'c'*64,
                         verified='DIGEST_SUBJECT_VCS_DOCKERFILE_ARGS_BASE_MATERIALS',signature='UNSIGNED')
        proof.write_text(json.dumps(proof_value))
        args=SimpleNamespace(qualification=str(qualified),commit=self.commit,tag='v0.9.1-beta.1',
                             repository='owner/homecloud',backend_archive='backend.tar',frontend_archive='frontend.tar',
                             run_id='1',attempt='1',
                             backend_proof=str(proof),frontend_proof=str(proof))
        for changed in ('archive', 'platform', 'config', 'provenance', None):
            fake=SimpleNamespace(file_digest=lambda path:'sha256:'+('f' if changed=='archive' else 'b')*64,
                                 identity=lambda path:('sha256:'+('f' if changed=='platform' else 'b')*64,
                                                       dict(config=dict(digest='sha256:'+('f' if changed=='config' else 'b')*64)), {}))
            spec=SimpleNamespace(loader=SimpleNamespace(exec_module=lambda module:None))
            verified={**proof_value, 'platform_digest':'sha256:'+('f' if changed=='provenance' else 'b')*64}
            with patch.object(r.importlib.util,'spec_from_file_location',return_value=spec), \
                 patch.object(r.importlib.util,'module_from_spec',return_value=fake), \
                 patch.object(r.provenance,'Archive'), patch.object(r.provenance,'verify',return_value=verified):
                with self.subTest(changed=changed):
                    if changed:
                        with self.assertRaises(ValueError):
                            r.verify_qualified(args)
                    else:
                        with contextlib.redirect_stdout(io.StringIO()):
                            r.verify_qualified(args)

    def test_user_deployment_contract_contains_all_runtime_inputs(self):
        expected = {
            'docker-compose.yml',
            'docker-compose.production.yml',
            'docker-compose.production-updates.yml',
            'deploy/user/install.sh',
            'deploy/user/probe.py',
            'deploy/user/generate.py',
            'deploy/user/update-worker.py',
            'deploy/user/bootstrap.py',
            'deploy/user/bootstrap.sh',
            'deploy/user/release-public.b64',
            'deploy/user/systemd/homecloud-user-update.path',
            'deploy/user/systemd/homecloud-user-update.service',
            'deploy/user/systemd/homecloud-user-update-archive.service',
            'deploy/user/systemd/homecloud-user-update-archive.timer',
            'deploy/linux/preflight.py',
            'deploy/linux/startup-gate.sh',
            'deploy/ingress/19-validate-public-host.sh',
            'deploy/ingress/default.conf.template',
            'deploy/ingress/upgrade.conf',
            'scripts/backup-production.py',
            'scripts/backup-production.sh',
            'scripts/backup.sh',
            'scripts/backup-dump-structure.sh',
            'scripts/restore.sh',
            'scripts/restore-offsite.sh',
            'scripts/restore_maintenance.py',
            'scripts/restore_storage.py',
            'scripts/recovery_config.py',
            'scripts/recovery_storage.py',
            'scripts/recovery-config.sh',
            'scripts/recovery-storage.sh',
            'scripts/recovery-pending.sql',
            'scripts/reconcile.py',
            'deploy/linux/maintenance-inhibit.py',
        }

        self.assertEqual(set(r.USER_DEPLOYMENT_PATHS), expected)
        self.assertEqual(len(r.USER_DEPLOYMENT_PATHS), len(expected))
        self.assertEqual(len(r.SOURCE_PATHS), len(set(r.SOURCE_PATHS)))
        self.assertTrue(expected.issubset(r.SOURCE_PATHS))
        self.assertIn('docs/security/image-security-policy.md', r.SOURCE_PATHS)
        for name in ('scripts/ci/sec02-provenance.py', 'scripts/ci/sec02-provenance.lock.json',
                     '.github/workflows/sec02-oci-provenance.yml', '.github/workflows/sec02-oci-transfer.yml'):
            self.assertIn(name, r.SOURCE_PATHS)

        checkout = Path(__file__).resolve().parents[2]

        for name in r.SOURCE_PATHS:
            with self.subTest(name=name):
                target = checkout / name
                self.assertTrue(target.is_file())
                self.assertFalse(target.is_symlink())
                self.assertEqual(target.resolve(), target)

    def test_bootstrap_deployment_contract_matches_ci(self):
        import ast

        checkout = Path(__file__).resolve().parents[2]
        source = (checkout / 'deploy/user/bootstrap.py').read_text()

        tree = ast.parse(source)

        actual = next(
            ast.literal_eval(node.value)
            for node in tree.body
            if isinstance(node, ast.Assign)
            and any(
                isinstance(target, ast.Name)
                and target.id == 'USER_DEPLOYMENT_PATHS'
                for target in node.targets
            )
        )

        self.assertEqual(actual, r.USER_DEPLOYMENT_PATHS)

        worker_tree = ast.parse(
            (checkout / 'deploy/user/update-worker.py').read_text())

        worker_paths = next(
            ast.literal_eval(node.value)
            for node in worker_tree.body
            if isinstance(node, ast.Assign)
            and any(
                isinstance(target, ast.Name)
                and target.id == 'USER_DEPLOYMENT_PATHS'
                for target in node.targets
            )
        )

        self.assertEqual(worker_paths, r.USER_DEPLOYMENT_PATHS)

    def test_every_user_deployment_input_is_mandatory(self):
        for name in r.USER_DEPLOYMENT_PATHS:
            with self.subTest(missing=name):
                candidate = self.manifest()
                del candidate['source_files'][name]

                # Recompute checksum to ensure the missing source
                # contract itself causes refusal.
                candidate['manifest_sha256'] = r.identity(candidate)

                with self.assertRaisesRegex(
                    ValueError, 'incomplete user deployment contract'
                ):
                    r.shape(candidate)

    def test_complete_v3_release_manifest(self):
        value = self.manifest()
        q = value['production_qualification']

        q.update(
            format=r.QUALIFICATION_V3_FORMAT,
            policy=r.QUALIFICATION_V3_POLICY,
        )

        q.pop('environments')
        q.pop('raw_bases')

        q['build'] = {'buildkit': q['build']['buildkit']}

        for group in ('runtime', 'build'):
            for artifact in q[group].values():
                artifact.update(
                    format='homecloud-qualified-artifact-v1',
                    production='NO_GO',
                )

        value['manifest_sha256'] = r.identity(value)
        r.shape(value)

        # Новый контракт не ослабляет связь
        # опубликованного образа с квалифицированным OCI.
        value['images']['backend']['provenance_verification'][
            'platform_digest'
        ] = 'sha256:' + 'f' * 64

        value['manifest_sha256'] = r.identity(value)

        with self.assertRaisesRegex(ValueError, 'published/qualified'):
            r.shape(value)

    def test_publisher_rejects_unknown_qualification_contract(self):
        value = self.manifest()
        value['production_qualification']['format'] = 'unknown'
        value['manifest_sha256'] = r.identity(value)

        with self.assertRaisesRegex(
            ValueError, 'unsupported qualification format'
        ):
            r.shape(value)


    def test_valid_candidate(self):
        r.shape(self.manifest())

    def test_release_rejects_missing_security_tool_source_hash(self):
        for name in ('scripts/ci/qualify-apt-tool.sh',
                     'scripts/ci/install-oci-scanner.sh',
                     'scripts/ci/minimize-publication.py'):
            with self.subTest(missing=name):
                candidate = self.manifest()
                self.assertIn(name, candidate['source_files'])
                del candidate['source_files'][name]
                candidate['manifest_sha256'] = r.identity(candidate)
                with self.assertRaisesRegex(ValueError, 'incomplete source contract'):
                    r.shape(candidate)

    def historical_manifest(self, v3=False, current=False):
        excluded = {
            'scripts/ci/minimize-publication.py',
            'scripts/ci/sec03-provenance.py',
            'scripts/ci/sec03-provenance.lock.json',
            'scripts/ci/sec03-build-evidence.py',
            'scripts/ci/sec03-recipes.lock.json',
            '.github/workflows/sec03-oci-provenance.yml',
            '.github/workflows/sec03-oci-transfer.yml',
            'scripts/ci/ingress/Dockerfile',
        }

        paths = tuple(
            path for path in r.SOURCE_PATHS
            if current or path not in excluded
        )

        publication = tuple(
            path for path in paths
            if path not in r.USER_DEPLOYMENT_PATHS
        )

        historical = self.root / 'scripts/ci/release.py'
        historical.parent.mkdir(parents=True, exist_ok=True)

        # This source must never be executed by the validator.
        historical.write_text(
            'USER_DEPLOYMENT_PATHS = '
            + repr(r.USER_DEPLOYMENT_PATHS)
            + '\nSOURCE_PATHS = '
            + repr(publication)
            + ' + USER_DEPLOYMENT_PATHS\n'
            + 'raise AssertionError("Historical source executed")\n'
        )

        self.git('add', 'scripts/ci/release.py')
        self.git('commit', '-qm', 'Исторический тестовый контракт')
        self.commit = self.git('rev-parse', 'HEAD')

        tag = 'v0.9.1-beta.2'

        self.git('tag', '-a', tag, '-m', 'Историческая аннотация')
        self.git(
            'update-ref', 'refs/remotes/origin/main', self.commit
        )

        value = self.manifest()

        value['tag'] = tag
        value['tag_object'] = self.git(
            'rev-parse', 'refs/tags/' + tag
        )

        value['source_files'] = {
            path: digest
            for path, digest in value['source_files'].items()
            if path in paths
            or path.startswith('backend/src/migrations/')
        }

        value['source_files']['scripts/ci/release.py'] = (
            r.hashlib.sha256(historical.read_bytes()).hexdigest()
        )

        for image in value['images'].values():
            image['version'] = tag
            image['provenance_verification']['version'] = tag

        if v3:
            q = value['production_qualification']

            q.update(
                format=r.QUALIFICATION_V3_FORMAT,
                policy=r.QUALIFICATION_V3_POLICY,
            )

            q.pop('environments')
            q.pop('raw_bases')

            q['build'] = {'buildkit': q['build']['buildkit']}

            for group in ('runtime', 'build'):
                for artifact in q[group].values():
                    artifact.update(
                        format='homecloud-qualified-artifact-v1',
                        production='NO_GO',
                    )

        value['manifest_sha256'] = r.identity(value)

        return value

    def test_historical_v2_source_contract(self):
        value = self.historical_manifest()

        with self.assertRaisesRegex(
            ValueError, 'incomplete source contract'
        ):
            r.shape(value)

        r.historical_shape(value, self.root)

    def test_historical_v3_source_contract(self):
        value = self.historical_manifest(v3=True)
        r.historical_shape(value, self.root)

    def test_historical_reconcile(self):
        value = self.historical_manifest(v3=True)

        manifest = self.root / 'historical.json'
        manifest.write_text(json.dumps(value))

        args = type('Args', (), dict(
            github_sha=self.commit,
            manifest=str(manifest),
            deployment=None,
        ))()

        output = io.StringIO()

        with contextlib.redirect_stdout(output):
            self.assertEqual(r.reconcile(args), 2)

        result = json.loads(output.getvalue())

        self.assertEqual(
            result['release']['commit'], value['commit']
        )

    def test_historical_missing_mandatory_source_blocked(self):
        value = self.historical_manifest(v3=True)

        value['source_files'].pop('scripts/ci/images.lock.json')
        value['manifest_sha256'] = r.identity(value)

        with self.assertRaisesRegex(
            ValueError, 'incomplete source contract'
        ):
            r.historical_shape(value, self.root)

    def test_historical_wrong_tag_object_blocked(self):
        value = self.historical_manifest()

        value['tag_object'] = 'f' * 40
        value['manifest_sha256'] = r.identity(value)

        with self.assertRaisesRegex(
            ValueError, 'historical tag object mismatch'
        ):
            r.historical_shape(value, self.root)

    def test_historical_wrong_commit_blocked(self):
        value = self.historical_manifest()

        value['commit'] = self.git('rev-parse', 'HEAD^')
        value['manifest_sha256'] = r.identity(value)

        with self.assertRaisesRegex(
            ValueError, 'historical tag commit mismatch'
        ):
            r.historical_shape(value, self.root)

    def test_historical_untrusted_main_history_blocked(self):
        value = self.historical_manifest()

        self.git(
            'update-ref', 'refs/remotes/origin/main',
            self.git('rev-parse', 'HEAD^'),
        )

        with self.assertRaises(subprocess.CalledProcessError):
            r.historical_shape(value, self.root)

    def test_historical_source_hash_mismatch_blocked(self):
        value = self.historical_manifest()

        value['source_files']['scripts/ci/release.py'] = 'f' * 64
        value['manifest_sha256'] = r.identity(value)

        with self.assertRaisesRegex(
            ValueError, 'historical source contract hash mismatch'
        ):
            r.historical_shape(value, self.root)

    def test_current_contract_cannot_use_historical_fallback(self):
        value = self.historical_manifest(v3=True, current=True)

        value['source_files'].pop(
            'scripts/ci/minimize-publication.py'
        )

        value['manifest_sha256'] = r.identity(value)

        with self.assertRaisesRegex(
            ValueError, 'incomplete source contract'
        ):
            r.shape(value)

        with self.assertRaisesRegex(
            ValueError, 'incomplete source contract'
        ):
            r.historical_shape(value, self.root)

    def test_historical_deployment_contract_remains_mandatory(self):
        value = self.historical_manifest(v3=True)

        value['source_files'].pop(
            'deploy/user/update-worker.py'
        )

        value['manifest_sha256'] = r.identity(value)

        with self.assertRaisesRegex(
            ValueError, 'incomplete user deployment contract'
        ):
            r.historical_shape(value, self.root)

    def test_broken_identity(self):
        value = self.manifest()
        value['tag'] = 'v0.9.1-beta.2'
        with self.assertRaises(ValueError):
            r.shape(value)

    def test_digest_pair_platform_ci_fail_closed(self):
        original = self.manifest()
        mutations = [lambda x:x['images'].pop('frontend'),
                     lambda x:x['images']['backend'].update(digest='latest'),
                     lambda x:x['images']['backend'].update(revision='b'*40),
                     lambda x:x['images']['frontend'].update(platform='linux/arm64'),
                     lambda x:x['ci'].update(status='skipped'),
                     lambda x:x.update(deployment_status='DEPLOYED'),
                     lambda x:x['base_images'].update(node='node:latest'),
                     lambda x:x['source_files'].pop('scripts/ci/images.lock.json'),
                     lambda x:x.pop('tag_object'),
                     lambda x:x['images']['backend'].pop('provenance_verification'),
                     lambda x:x['images']['backend']['provenance_verification'].update(commit='b'*40),
                     lambda x:x['images']['frontend']['provenance_verification'].update(index_digest='sha256:'+'b'*64)]
        for mutate in mutations:
            value = copy.deepcopy(original)
            mutate(value)
            value['manifest_sha256'] = r.identity(value)
            with self.assertRaises((ValueError, KeyError)):
                r.shape(value)

    def test_unknown_not_green(self):
        args = type('Args', (), dict(github_sha=self.commit, manifest=None, deployment=None))()
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(r.reconcile(args), 2)

    def test_missing_digests_and_schema_drift(self):
        manifest = self.root/'manifest.json'
        manifest.write_text(json.dumps(self.manifest()))
        deployment = self.root/'deployment.json'
        deployment.write_text(json.dumps(dict(source_revision=self.commit, observed_at='2026-10-13', evidence='fixture', images={}, applied_migrations=['Wrong'])))
        args = type('Args', (), dict(github_sha=self.commit, manifest=str(manifest), deployment=str(deployment)))()
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(r.reconcile(args), 2)
        self.assertIn('Deployment digests missing or differ', output.getvalue())
        self.assertIn('Applied migrations / release schema differs', output.getvalue())

    def test_registry_verification_rejects_bad_labels_or_platform(self):
        args = type('Args', (), dict(tag='v0.9.1-beta.1', commit=self.commit, repository='owner/homecloud',
                    backend='sha256:'+'a'*64, frontend='sha256:'+'b'*64, run_id='1', attempt='1', qualification=str(self.root/'qualification.json'), output=str(self.root/'lock.json')))()
        (self.root/'qualification.json').write_text(json.dumps(self.qualification()))
        for error in ('revision', 'platform', 'digest', 'pair', 'role'):
            def inspect(*command):
                if command[:3] != ('docker', 'image', 'inspect'):
                    return r.git(*command[1:])
                ref = command[-1]
                role = ref.split('/')[-1].split('@')[0]
                labels = {'org.opencontainers.image.revision':self.commit, 'org.opencontainers.image.version':args.tag,
                          'org.opencontainers.image.source':'https://github.com/owner/homecloud',
                          'io.homecloud.role':role, 'io.homecloud.pair':self.commit}
                image = dict(RepoDigests=[ref], Os='linux', Architecture='amd64', Config=dict(Labels=labels))
                if error == 'platform': image['Architecture']='arm64'
                if error == 'digest': image['RepoDigests']=[]
                if error == 'revision': labels['org.opencontainers.image.revision']='b'*40
                if error == 'pair': labels['io.homecloud.pair']='c'*40
                if error == 'role': labels['io.homecloud.role']='wrong'
                return json.dumps([image])
            with patch.object(r, 'verify_tag'), patch.object(r, 'run', side_effect=inspect), patch.object(r.subprocess, 'run'):
                with self.assertRaises(ValueError):
                    r.create(args)

    def test_mac_root_selects_actual_checkout(self):
        args = type('Args', (), dict(github_sha=self.commit, manifest=None, deployment=None, mac_root=str(self.root)))()
        original = r.ROOT
        r.ROOT = self.root/'not-a-repository'
        output = io.StringIO()
        try:
            with contextlib.redirect_stdout(output):
                self.assertEqual(r.reconcile(args), 2)
        finally:
            r.ROOT = original
        result = json.loads(output.getvalue())
        self.assertEqual(result['mac_commit'], self.commit)
        self.assertEqual(result['mac_root'], str(self.root.resolve()))

    def test_nested_mac_root_blocked(self):
        nested = self.root/'nested'
        nested.mkdir()
        args = type('Args', (), dict(github_sha=self.commit, manifest=None, deployment=None, mac_root=str(nested)))()
        with self.assertRaisesRegex(ValueError, 'checkout root'):
            r.reconcile(args)

    def test_unfounded_snapshot_blocked(self):
        deployment = self.root/'deployment.json'
        args = type('Args', (), dict(github_sha=self.commit, manifest=None, deployment=str(deployment)))()
        for evidence, observed in [('', '2026-10-13'), ('   ', '2026-10-13'), ('fixture', ''),
                                   ('fixture', '2026-02-30'), ('fixture', '2026-10-13T12:00:00')]:
            deployment.write_text(json.dumps(dict(source_revision=self.commit, evidence=evidence, observed_at=observed)))
            with self.assertRaises(ValueError):
                r.reconcile(args)


class QualificationV3Tests(unittest.TestCase):
    def setUp(self):
        self.commit = 'a' * 40

    def qualification(self):
        def artifact(role):
            return dict(
                format='homecloud-qualified-artifact-v1',
                role=role,
                source_commit=self.commit,
                platform='linux/amd64',
                production='NO_GO',
                binding='ARCHIVE_MANIFEST_CONFIG_SCAN_VERIFIED',
                gate='PASS',
                findings={'LOW': 2, 'MEDIUM': 1},
                **{
                    key: 'sha256:' + 'b' * 64
                    for key in (
                        'archive_sha256', 'platform_digest',
                        'config_digest', 'scan_sha256',
                    )
                },
            )

        return dict(
            format=r.QUALIFICATION_V3_FORMAT,
            qualification_profile='release',
            source_commit=self.commit,
            ci=dict(run_id='123', attempt='1'),
            status='PASS',
            coverage='COVERED',
            policy=r.QUALIFICATION_V3_POLICY,
            production='NO_GO',
            errors=[],
            runtime={
                role: artifact(role)
                for role in r.RUNTIME
            },
            build={'buildkit': artifact('buildkit')},
        )

    def test_exact_v3_coverage(self):
        value = self.qualification()
        self.assertEqual(len(value['runtime']), 4)
        self.assertEqual(len(value['build']), 1)
        self.assertIs(
            r.qualification_v3(
                value, self.commit, '123', '1'
            ),
            value,
        )

    def test_v3_cannot_masquerade_as_v2(self):
        value = self.qualification()

        with self.assertRaises(ValueError):
            r.qualification(value, self.commit)

        value['format'] = (
            'homecloud-production-qualification-v2'
        )

        with self.assertRaises(ValueError):
            r.qualification(value, self.commit)

        with self.assertRaises(ValueError):
            r.qualification_v3(value, self.commit)

    def test_v3_rejects_missing_or_extra_artifacts(self):
        for group in ('runtime', 'build'):
            for role in self.qualification()[group]:
                with self.subTest(group=group, missing=role):
                    value = self.qualification()
                    value[group].pop(role)

                    with self.assertRaises(ValueError):
                        r.qualification_v3(value, self.commit)

            with self.subTest(group=group, extra=True):
                value = self.qualification()
                value[group]['unexpected'] = {}

                with self.assertRaises(ValueError):
                    r.qualification_v3(value, self.commit)

    def test_v3_rejects_wrong_source_or_policy(self):
        cases = [
            dict(source_commit='c' * 40),
            dict(qualification_profile='pull-request'),
            dict(format='unknown'),
            dict(policy='OWNER_APPROVED_NO_CVE_EXCEPTIONS'),
            dict(status='BLOCKED'),
            dict(coverage='INCOMPLETE'),
            dict(production='GO'),
            dict(errors=['missing scan']),
            dict(environments={}),
            dict(raw_bases={}),
            dict(ci={'run_id': '0', 'attempt': '1'}),
            dict(ci={'run_id': '123', 'attempt': '-1'}),
            dict(ci={'run_id': '123', 'attempt': 1}),
        ]

        for changes in cases:
            with self.subTest(changes=changes):
                value = self.qualification()
                value.update(changes)

                with self.assertRaises(ValueError):
                    r.qualification_v3(value, self.commit)

    def test_v3_requires_exact_run_and_attempt(self):
        for run_id, attempt in (
            ('999', '1'), ('123', '2'),
            ('123', None), (None, '1'),
        ):
            with self.subTest(run_id=run_id, attempt=attempt):
                with self.assertRaises(ValueError):
                    r.qualification_v3(
                        self.qualification(),
                        self.commit,
                        run_id,
                        attempt,
                    )

    def test_v3_rejects_invalid_artifact_binding(self):
        mutations = [
            dict(format='unknown'),
            dict(role='frontend'),
            dict(source_commit='d' * 40),
            dict(platform='linux/arm64'),
            dict(production='GO'),
            dict(binding='UNVERIFIED'),
            dict(gate='BLOCKED'),
            dict(archive_sha256='bad'),
            dict(platform_digest='latest'),
            dict(config_digest=None),
            dict(scan_sha256=''),
            dict(findings={'HIGH': 1}),
            dict(findings={'CRITICAL': 1}),
            dict(findings={'HIGH': -1}),
            dict(findings={'HIGH': False}),
            dict(findings={'MEDIUM': '0'}),
            dict(findings={'unknown': 1}),
            dict(findings=None),
        ]

        for changes in mutations:
            with self.subTest(changes=changes):
                value = self.qualification()
                value['runtime']['backend'].update(changes)

                with self.assertRaises(ValueError):
                    r.qualification_v3(value, self.commit)

    def test_v3_requires_findings_and_all_digests(self):
        for key in (
            'findings', 'archive_sha256', 'platform_digest',
            'config_digest', 'scan_sha256', 'binding',
        ):
            with self.subTest(missing=key):
                value = self.qualification()
                value['runtime']['backend'].pop(key)

                with self.assertRaises(ValueError):
                    r.qualification_v3(value, self.commit)


class AuditTests(unittest.TestCase):
    def report(self, **updates):
        counts = dict(info=0, low=0, moderate=0, high=0, critical=0, total=0)
        counts.update(updates)
        return dict(metadata=dict(vulnerabilities=counts))

    def test_high_critical_block_and_moderate_visible(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(a.check(self.report(high=1, total=1)))
            self.assertFalse(a.check(self.report(critical=1, total=1)))
            self.assertTrue(a.check(self.report(moderate=1, total=1)))

    def test_invalid_response_blocked(self):
        for report in (self.report(total=1), self.report(high=-1, total=-1), dict(error='offline', **self.report())):
            with self.assertRaises(ValueError):
                a.check(report)


if __name__ == '__main__':
    unittest.main()
