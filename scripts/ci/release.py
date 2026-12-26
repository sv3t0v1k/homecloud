#!/usr/bin/env python3
"""D5.1 candidate provenance; separate from qualified homecloud-release-v1/D1."""
import argparse
import ast
import base64
from datetime import date, datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import provenance

ROOT = Path(__file__).resolve().parents[2]
EXCLUDED = ':(top,exclude)scripts/tests/PHASE-5.3.1-TEST-AUDIT.md'
SHA = re.compile(r'^[a-f0-9]{40}$')
TAG = re.compile(r'^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-beta\.([1-9][0-9]*))?$')
DIGEST = re.compile(r'^sha256:[a-f0-9]{64}$')
REPO = re.compile(r'^[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9_.-]*$')
# Complete user installation and runtime deployment contract.
# Every file must be covered by signed release-lock source_files.
USER_DEPLOYMENT_PATHS = (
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
)
SOURCE_PATHS = ('docker-compose.project-test.yml',
                'backend/Dockerfile', 'frontend/Dockerfile', 'backend/package-lock.json',
                'frontend/package-lock.json', 'scripts/ci/images.lock.json',
                '.github/workflows/ci.yml', '.github/workflows/release.yml', 'scripts/ci/release.py',
                'scripts/ci/provenance.py', 'scripts/ci/images.platforms.json',
                'scripts/ci/install-trivy.sh', 'scripts/ci/scan-image.sh', 'scripts/ci/scan-evidence.py',
                'scripts/ci/provenance-pair.py', 'scripts/ci/scan-policy.py',
                'scripts/ci/scan-environment.sh', 'scripts/ci/environment-evidence.py',
                'scripts/ci/oci-scan-binding.py', 'scripts/ci/policy-coverage.py',
                'scripts/ci/stage-cache-proof.py', 'scripts/ci/qualify-stages.sh',
                'scripts/ci/production-images.lock.json', 'scripts/ci/secret-findings.py',
                'scripts/ci/sec02-provenance.py', 'scripts/ci/sec02-provenance.lock.json',
                'scripts/ci/sec02-build-evidence.py', 'scripts/ci/sec02-candidates.lock.json',
                '.github/workflows/sec02-oci-provenance.yml', '.github/workflows/sec02-oci-transfer.yml',
                'scripts/ci/sec03-provenance.py', 'scripts/ci/sec03-provenance.lock.json',
                'scripts/ci/sec03-build-evidence.py', 'scripts/ci/sec03-recipes.lock.json',
                '.github/workflows/sec03-oci-provenance.yml', '.github/workflows/sec03-oci-transfer.yml',
                'scripts/ci/ingress/Dockerfile',
                'deploy/site-edge/maintenance_contract.py',
                'deploy/site-edge/maintenance.html',
                'deploy/site-edge/maintenance.json',
                'deploy/site-edge/maintenance-admin.html',
                'scripts/ci/generate-site-edge-capsule.py',
                'scripts/ci/skopeo-closure.py', 'scripts/ci/ci-gate.py',
                'scripts/ci/qualify-apt-tool.sh', 'scripts/ci/install-oci-scanner.sh',
                'scripts/ci/test-routing.py', 'scripts/ci/audit-domains.py',
                'scripts/ci/test-user-installer.sh',
                'scripts/ci/run-backend-unprivileged.sh',
                'scripts/ci/minimize-runner.py',
                'scripts/ci/minimize-publication.py',
                'backend/native/build.sh',
                'backend/native/preview-decoder.c',
                'backend/native/office-kit.c',
                'backend/src/previews/isolated-preview/contract.ts',
                'backend/src/previews/isolated-preview/worker.ts',
                'backend/src/previews/isolated-preview/sandbox.ts',
                'backend/src/previews/isolated-preview/client.ts',
                'backend/docker/office-package.py',
                'backend/src/previews/isolated-preview/office-client.ts',
                'backend/src/previews/isolated-preview/office-contract.ts',
                'backend/src/previews/isolated-preview/office-render.ts',
                'backend/src/previews/office-preview.ts',
                'docs/image-security-policy.md',
                'docs/security/image-security-policy.md',
                'deploy/user/release-catalog.py',
                'deploy/user/update-compatibility.py',
                'deploy/user/update-backup.py',
                'deploy/user/update-db-checkpoint.py') + USER_DEPLOYMENT_PATHS
RUNTIME = {'backend', 'frontend', 'postgres', 'ingress'}
BUILD = {'backend-deps', 'backend-builder', 'frontend-deps', 'frontend-builder', 'buildkit'}
ENVIRONMENTS = {'backend', 'pr-fast-backend', 'frontend', 'configuration', 'image-build-backend', 'image-build-frontend',
                'provenance-pair', 'base-node', 'base-nginx', 'base-postgres', 'base-node-ci',
                'security-backend', 'security-frontend', 'secrets',
                'support-postgres', 'support-ingress', 'support-buildkit'}


def run(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True, stderr=subprocess.PIPE).strip()


def git(*args):
    return run('git', *args)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify_tag(tag, commit):
    require(bool(TAG.fullmatch(tag) and SHA.fullmatch(commit)), 'invalid beta tag or full commit')
    require(git('cat-file', '-t', 'refs/tags/'+tag) == 'tag', 'annotated tag required')
    require(git('rev-parse', 'refs/tags/'+tag+'^{commit}') == commit, 'tag/commit mismatch')
    require(git('rev-parse', 'HEAD') == commit, 'checkout/commit mismatch')
    require(not git('diff', '--name-only', 'HEAD', '--', '.', EXCLUDED), 'dirty tracked checkout')


def file_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def identity(value):
    body = {k: v for k, v in value.items() if k != 'manifest_sha256'}
    return hashlib.sha256(json.dumps(body, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def qualification(value, commit, run_id=None, attempt=None):
    require(value.get('format') == 'homecloud-production-qualification-v2', 'missing production qualification')
    require(value.get('qualification_profile') == 'release', 'qualification is not release-profile evidence')
    require(value.get('source_commit') == commit, 'qualification/source mismatch')
    require(isinstance(value.get('ci'), dict)
            and all(isinstance(value['ci'].get(key), str) and value['ci'][key].isdigit()
                    for key in ('run_id', 'attempt')), 'missing qualification run identity')
    if run_id is not None:
        require(value['ci'] == dict(run_id=run_id, attempt=attempt), 'qualification/run mismatch')
    require(value.get('status') == 'PASS' and value.get('coverage') == 'COVERED', 'qualification blocked or incomplete')
    require(value.get('policy') == 'OWNER_APPROVED_NO_CVE_EXCEPTIONS'
            and value.get('production') == 'NO_GO' and value.get('errors') == [], 'unexpected qualification policy')
    for group, roles in (('runtime', RUNTIME), ('build', BUILD), ('environments', ENVIRONMENTS)):
        require(set(value[group]) == roles, 'incomplete qualification: '+group)
        for role, item in value[group].items():
            require(item.get('gate') == 'PASS' and item.get('source_commit') == commit,
                    'blocked or mismatched qualification: '+group+'/'+role)
            if group != 'environments':
                require(item.get('role') == role and item.get('platform') == 'linux/amd64'
                        and item.get('binding') == 'ARCHIVE_MANIFEST_CONFIG_SCAN_VERIFIED', 'invalid artifact binding')
                require(all(DIGEST.fullmatch(item.get(k, '')) for k in
                            ('archive_sha256', 'platform_digest', 'config_digest', 'scan_sha256')), 'invalid bound digest')
                require(not item.get('findings', {}).get('HIGH', 0)
                        and not item.get('findings', {}).get('CRITICAL', 0), 'qualified artifact has high/critical')
            else:
                expected = ({'rootfs', 'global-npm', 'tools', 'component'} if role in ('backend', 'pr-fast-backend', 'frontend', 'security-backend', 'security-frontend')
                            else {'rootfs', 'global-npm', 'tools'})
                require(set(item.get('scans', {})) == expected, 'environment scan coverage is incomplete')
                rootfs = item['scans']['rootfs']
                backend_host = role in ('backend', 'pr-fast-backend')
                expected_policy = ('GITHUB_HOSTED_BACKEND_UNCHANGED_OS'
                                   if backend_host else 'GITHUB_HOSTED_PLATFORM_ASSURANCE')
                require(item.get('runner_policy') == expected_policy
                        and rootfs.get('gate') == 'PLATFORM_ASSURANCE'
                        and rootfs.get('risk_domain') == 'github-hosted-runner-platform'
                        and rootfs.get('raw_findings_retained') is True,
                        'GitHub-hosted runner evidence lacks platform assurance')
                if backend_host:
                    require(re.fullmatch(r'[a-f0-9]{64}', rootfs.get('backend_os_baseline_sha256', '')),
                            'missing backend OS baseline qualification')
                for name, scan in item['scans'].items():
                    if name == 'rootfs':
                        continue
                    require(scan.get('gate') == 'PASS'
                            and not scan.get('findings', {}).get('HIGH', 0)
                            and not scan.get('findings', {}).get('CRITICAL', 0),
                            'controlled environment has high/critical: '+role+'/'+name)
    require(set(value['raw_bases']) == {'node', 'nginx', 'postgres', 'node-ci'}
            and all(item.get('gate') == 'DIAGNOSTIC' for item in value['raw_bases'].values()), 'missing raw diagnostics')
    return value



QUALIFICATION_V3_FORMAT = 'homecloud-production-qualification-v3'
QUALIFICATION_V3_POLICY = 'OWNER_APPROVED_RUNTIME_ARTIFACTS_V3_NO_CVE_EXCEPTIONS'


def qualification_v3(value, commit, run_id=None, attempt=None):
    """Validate reduced exact-artifact coverage without claiming v2 coverage."""
    require(type(value) is dict, 'invalid v3 qualification')
    require(set(value) == {
        'format', 'qualification_profile', 'source_commit', 'ci',
        'status', 'coverage', 'policy', 'production', 'errors',
        'runtime', 'build',
    }, 'invalid v3 qualification fields')

    require(value['format'] == QUALIFICATION_V3_FORMAT,
            'invalid v3 qualification format')
    require(value['qualification_profile'] == 'release',
            'qualification is not release-profile evidence')
    require(isinstance(commit, str) and SHA.fullmatch(commit)
            and value['source_commit'] == commit,
            'qualification/source mismatch')

    ci = value['ci']
    require(type(ci) is dict and set(ci) == {'run_id', 'attempt'}
            and all(type(ci[key]) is str
                    and re.fullmatch(r'[1-9][0-9]*', ci[key])
                    for key in ('run_id', 'attempt')),
            'invalid qualification run identity')

    if run_id is not None or attempt is not None:
        require(ci == dict(run_id=run_id, attempt=attempt),
                'qualification/run mismatch')

    require(value['status'] == 'PASS'
            and value['coverage'] == 'COVERED',
            'qualification blocked or incomplete')

    require(value['policy'] == QUALIFICATION_V3_POLICY
            and value['production'] == 'NO_GO'
            and value['errors'] == [],
            'unexpected v3 qualification policy')

    for group, roles in (
        ('runtime', RUNTIME),
        ('build', {'buildkit'}),
    ):
        artifacts = value[group]
        require(type(artifacts) is dict
                and set(artifacts) == roles,
                'incomplete v3 qualification: ' + group)

        for role, item in artifacts.items():
            label = group + '/' + role

            require(type(item) is dict
                    and item.get('format') ==
                        'homecloud-qualified-artifact-v1'
                    and item.get('role') == role
                    and item.get('source_commit') == commit
                    and item.get('platform') == 'linux/amd64'
                    and item.get('production') == 'NO_GO'
                    and item.get('binding') ==
                        'ARCHIVE_MANIFEST_CONFIG_SCAN_VERIFIED'
                    and item.get('gate') == 'PASS',
                    'invalid qualified artifact: ' + label)

            require(all(
                type(item.get(key)) is str
                and DIGEST.fullmatch(item[key])
                for key in (
                    'archive_sha256', 'platform_digest',
                    'config_digest', 'scan_sha256',
                )
            ), 'invalid bound digest: ' + label)

            findings = item.get('findings')
            require(type(findings) is dict
                    and set(findings) <= {
                        'UNKNOWN', 'LOW', 'MEDIUM',
                        'HIGH', 'CRITICAL',
                    }
                    and all(type(count) is int and count >= 0
                            for count in findings.values()),
                    'invalid vulnerability findings: ' + label)

            require(findings.get('HIGH', 0) == 0
                    and findings.get('CRITICAL', 0) == 0,
                    'qualified artifact has high/critical: ' + label)

    return value


def qualification_for_release(value, commit, run_id=None, attempt=None):
    """Dispatch only explicitly supported qualification contracts."""
    require(type(value) is dict, 'invalid production qualification')

    if value.get('format') == QUALIFICATION_V3_FORMAT:
        return qualification_v3(
            value, commit, run_id, attempt
        )

    require(
        value.get('format') == 'homecloud-production-qualification-v2',
        'unsupported qualification format'
    )

    return qualification(
        value, commit, run_id, attempt
    )


def verify_qualified(args):
    value = qualification_for_release(json.loads(Path(args.qualification).read_text()), args.commit, args.run_id, args.attempt)
    require(TAG.fullmatch(args.tag) and REPO.fullmatch(args.repository), 'invalid candidate source')
    spec = importlib.util.spec_from_file_location('oci_scan_binding', Path(__file__).with_name('oci-scan-binding.py'))
    binding = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(binding)
    for role in ('backend', 'frontend'):
        archive = getattr(args, role+'_archive')
        proof = json.loads(Path(getattr(args, role+'_proof')).read_text())
        bound = value['runtime'][role]
        require(binding.file_digest(archive) == bound['archive_sha256'], 'qualified archive changed: '+role)
        platform, manifest, _ = binding.identity(archive)
        require(platform == bound['platform_digest'] and manifest['config']['digest'] == bound['config_digest'],
                'qualified archive identity changed: '+role)
        verified = provenance.verify(provenance.Archive(archive), proof['index_digest'], role,
                                     args.commit, args.repository, args.tag)
        require(proof.get('format') == 'homecloud-provenance-dry-run-v1'
                and proof.get('status') == 'OFFLINE_OCI_VERIFIED'
                and proof.get('ghcr_state') == 'NOT_PUBLISHED_NOT_TESTED', 'invalid retained offline proof')
        require(all(proof.get(key) == verified.get(key) for key in
                    ('commit', 'repository', 'version', 'platform', 'index_digest', 'platform_digest',
                     'statement_digest', 'verified', 'signature')), 'retained/recomputed provenance mismatch')
        require(verified['platform_digest'] == bound['platform_digest'], 'qualification/provenance mismatch')
    print('PASS: exact qualified OCI candidates; registry writes NOT_RUN')


def openssl_binary():
    """OpenSSL 3.x с pkeyutl -rawin; LibreSSL не поддерживается."""
    candidate = os.environ.get('HOMECLOUD_OPENSSL', 'openssl')
    try:
        version = subprocess.check_output([candidate, 'version'], text=True,
                                          stderr=subprocess.PIPE).strip()
    except (OSError, subprocess.SubprocessError):
        raise ValueError('OpenSSL недоступен: ' + candidate)
    require(version.startswith('OpenSSL 3.'), 'требуется OpenSSL 3.x, получен: ' + version)
    return candidate


def read_key_b64(path, label):
    text = Path(path).read_text().strip()
    require(bool(re.fullmatch(r'[A-Za-z0-9+/=]+', text)), label + ': неверный формат base64')
    return base64.b64decode(text, validate=True)


def sign_lock(
    args, *, private_env='RELEASE_SIGNING_PRIVATE_KEY_B64'
):
    """Подписывает release-lock приватным ключом из окружения и сразу
    проверяет подпись репозиторным публичным ключом: несовпадение пары
    или отсутствие секрета блокирует публикацию (fail-closed)."""
    lock = Path(args.lock).resolve()
    require(lock.is_file(), 'release-lock не найден: ' + str(lock))
    public_der = read_key_b64(args.public_key, 'публичный ключ релизов')
    require(
        private_env in (
            'RELEASE_SIGNING_PRIVATE_KEY_B64',
            'TEST_SIGNING_PRIVATE_KEY_B64',
        ),
        'Неизвестный контекст подписи',
    )
    private_b64 = os.environ.get(private_env, '').strip()
    require(bool(private_b64),
            private_env + ' не задан: без подписи поставка не публикуется')
    require(bool(re.fullmatch(r'[A-Za-z0-9+/=]+', private_b64)),
            private_env + ': неверный формат base64')
    private_der = base64.b64decode(private_b64, validate=True)
    openssl = openssl_binary()
    with tempfile.TemporaryDirectory() as directory:
        private_path = Path(directory) / 'private.der'
        public_path = Path(directory) / 'public.der'
        signature_path = Path(directory) / 'signature.bin'
        private_path.write_bytes(private_der)
        os.chmod(private_path, 0o600)
        public_path.write_bytes(public_der)
        run(openssl, 'pkeyutl', '-sign', '-inkey', str(private_path), '-keyform', 'DER',
            '-rawin', '-in', str(lock), '-out', str(signature_path))
        run(openssl, 'pkeyutl', '-verify', '-pubin', '-inkey', str(public_path), '-keyform', 'DER',
            '-rawin', '-in', str(lock), '-sigfile', str(signature_path))
        signature = signature_path.read_bytes()
    require(len(signature) == 64, 'неожиданный размер подписи Ed25519')
    Path(args.signature).write_text(base64.b64encode(signature).decode() + '\n')
    print('PASS: release-lock подписан, подпись соответствует репозиторному ключу')


def verify_lock_sig(args):
    """Проверяет подпись release-lock репозиторным публичным ключом."""
    lock = Path(args.lock).resolve()
    require(lock.is_file(), 'release-lock не найден: ' + str(lock))
    public_der = read_key_b64(args.public_key, 'публичный ключ релизов')
    signature = read_key_b64(args.signature, 'подпись release-lock')
    require(len(signature) == 64, 'подпись Ed25519 обязана быть 64 байта')
    openssl = openssl_binary()
    with tempfile.TemporaryDirectory() as directory:
        public_path = Path(directory) / 'public.der'
        signature_path = Path(directory) / 'signature.bin'
        public_path.write_bytes(public_der)
        signature_path.write_bytes(signature)
        run(openssl, 'pkeyutl', '-verify', '-pubin', '-inkey', str(public_path), '-keyform', 'DER',
            '-rawin', '-in', str(lock), '-sigfile', str(signature_path))
    print('PASS: подпись release-lock соответствует репозиторному ключу')


def historical_source_paths(value, checkout):
    """Read the exact contract from a trusted, locally available release tag.

    Historical Python source is parsed, never imported or executed.
    No network operations are performed by this offline validator.
    """
    require(
        bool(TAG.fullmatch(value['tag'])
             and SHA.fullmatch(value['commit'])
             and SHA.fullmatch(value['tag_object'])),
        'invalid historical release identity',
    )

    def trusted_git(*args):
        return subprocess.check_output(
            [
                'git', '--no-replace-objects',
                '-C', str(checkout), *args,
            ],
            stderr=subprocess.PIPE,
            env={**os.environ, 'GIT_OPTIONAL_LOCKS': '0'},
        )

    ref = 'refs/tags/' + value['tag']

    require(
        trusted_git('cat-file', '-t', ref).strip() == b'tag',
        'historical annotated tag required',
    )

    require(
        trusted_git(
            'rev-parse', '--verify', ref + '^{tag}'
        ).decode().strip() == value['tag_object'],
        'historical tag object mismatch',
    )

    require(
        trusted_git(
            'rev-parse', '--verify', ref + '^{commit}'
        ).decode().strip() == value['commit'],
        'historical tag commit mismatch',
    )

    # Trust the locally fetched protected MAIN history.
    # Missing history or an unrelated commit must fail closed.
    trusted_git(
        'merge-base', '--is-ancestor',
        value['commit'], 'refs/remotes/origin/main',
    )

    source = trusted_git(
        'show',
        value['commit'] + ':scripts/ci/release.py',
    )

    require(
        hashlib.sha256(source).hexdigest()
        == value['source_files'].get('scripts/ci/release.py'),
        'historical source contract hash mismatch',
    )

    try:
        tree = ast.parse(source)

        def assignment(name):
            matches = [
                node.value for node in tree.body
                if isinstance(node, ast.Assign)
                and any(
                    isinstance(target, ast.Name)
                    and target.id == name
                    for target in node.targets
                )
            ]

            require(
                len(matches) == 1,
                'unsupported historical contract: ' + name,
            )

            return matches[0]

        def literal_paths(node):
            value = ast.literal_eval(node)

            require(
                isinstance(value, tuple)
                and bool(value)
                and all(
                    isinstance(path, str)
                    and bool(path)
                    for path in value
                ),
                'invalid historical source paths',
            )

            return value

        deployment = literal_paths(
            assignment('USER_DEPLOYMENT_PATHS')
        )

        expression = assignment('SOURCE_PATHS')

        require(
            isinstance(expression, ast.BinOp)
            and isinstance(expression.op, ast.Add)
            and isinstance(expression.right, ast.Name)
            and expression.right.id == 'USER_DEPLOYMENT_PATHS',
            'unsupported historical source contract',
        )

        paths = literal_paths(expression.left) + deployment

    except (SyntaxError, TypeError) as error:
        raise ValueError(
            'invalid historical source contract'
        ) from error

    require(
        len(paths) == len(set(paths)),
        'duplicate historical source paths',
    )

    require(
        all(
            not path.startswith('/')
            and all(
                part not in ('', '.', '..')
                for part in path.split('/')
            )
            for path in paths
        ),
        'unsafe historical source path',
    )

    require(
        set(USER_DEPLOYMENT_PATHS).issubset(paths),
        'incomplete historical user deployment contract',
    )

    require(
        'scripts/ci/release.py' in paths,
        'missing historical validator binding',
    )

    return paths


def historical_shape(value, checkout):
    paths = historical_source_paths(value, checkout)
    _shape(value, paths)


def shape(value):
    """Strict current publication contract."""
    _shape(value, SOURCE_PATHS)


def _shape(value, source_paths):
    require(value.get('format') == 'homecloud-ci-candidate-v1', 'not a CI candidate')
    require(bool(TAG.fullmatch(value['tag']) and SHA.fullmatch(value['commit'])), 'invalid source')
    require(bool(SHA.fullmatch(value['tag_object'])), 'missing annotated tag identity')
    require(bool(REPO.fullmatch(value['repository'])), 'invalid repository')
    require(value['ci']['status'] == 'success', 'unsuccessful CI')
    require(str(value['ci']['run_id']).isdigit() and str(value['ci']['attempt']).isdigit(), 'invalid CI identity')
    require(value['ci']['url'] == 'https://github.com/'+value['repository']+'/actions/runs/'+value['ci']['run_id'], 'invalid CI URL')
    require(value['deployment_status'] == 'NOT_DEPLOYED', 'candidate is not deployment evidence')
    require(bool(value['schema_migrations']) and all(isinstance(x, str) for x in value['schema_migrations']), 'missing schema contract')
    require(bool(value['source_files']) and all(re.fullmatch(r'[a-f0-9]{64}', x) for x in value['source_files'].values()), 'invalid source hashes')
    require(set(USER_DEPLOYMENT_PATHS).issubset(value['source_files']),
            'incomplete user deployment contract')
    require(set(source_paths).issubset(value['source_files']), 'incomplete source contract')
    require(any(x.startswith('backend/src/migrations/') for x in value['source_files']), 'missing migration source hashes')
    require(set(value['base_images']) == {'node', 'nginx', 'postgres'}, 'incomplete base lock')
    for role, ref in value['base_images'].items():
        require(bool(re.fullmatch(r'docker.io/library/'+role+r':[A-Za-z0-9_.-]+@sha256:[a-f0-9]{64}', ref)), 'unpinned base image')
    require(set(value['images']) == {'backend', 'frontend'}, 'full image pair required')
    qualified = qualification_for_release(value['production_qualification'], value['commit'], value['ci']['run_id'], value['ci']['attempt'])
    for role, image in value['images'].items():
        require(image['repository'] == 'ghcr.io/'+value['repository']+'/'+role, 'unexpected registry')
        require(bool(DIGEST.fullmatch(image['digest'])), 'immutable digest required')
        require(image['revision'] == value['commit'] and image['version'] == value['tag'], 'image/source mismatch')
        require(image['platform'] == 'linux/amd64', 'wrong platform')
        proof = image['provenance_verification']
        require(proof['index_digest'] == image['digest'], 'provenance index mismatch')
        require(proof['commit'] == value['commit'] and proof['version'] == value['tag'], 'provenance source mismatch')
        require(proof['repository'] == image['repository'], 'provenance repository mismatch')
        require(proof['verified'] == 'DIGEST_SUBJECT_VCS_DOCKERFILE_ARGS_BASE_MATERIALS', 'unverified provenance')
        require(proof['signature'] == 'UNSIGNED', 'unexpected signature claim')
        require(all(DIGEST.fullmatch(proof[k]) for k in ('platform_digest', 'statement_digest')), 'invalid provenance digest')
        require(proof['platform_digest'] == qualified['runtime'][role]['platform_digest'], 'published/qualified runtime mismatch')
    require(value['manifest_sha256'] == identity(value), 'manifest checksum mismatch')


def verify_support_manifests(qualified, references, authfile):
    """Recheck the exact already-qualified support manifests."""
    for role, group in (
        ('postgres', 'runtime'),
        ('ingress', 'runtime'),
        ('buildkit', 'build'),
    ):
        reference = references[role]

        require(type(reference) is str
                and reference.count('@') == 1,
                'invalid support image reference: ' + role)

        name, expected = reference.rsplit('@', 1)

        require(bool(name) and DIGEST.fullmatch(expected),
                'invalid support image digest: ' + role)

        require(
            qualified[group][role]['platform_digest'] == expected,
            'support qualification digest mismatch: ' + role,
        )

        # Remove optional tag, retain immutable digest.
        if ':' in name.rsplit('/', 1)[-1]:
            name = name.rsplit(':', 1)[0]

        source = name + '@' + expected

        raw = subprocess.check_output(
            [
                'skopeo', 'inspect', '--raw',
                '--authfile', str(authfile),
                'docker://' + source,
            ],
            timeout=90,
        )

        require(
            'sha256:' + hashlib.sha256(raw).hexdigest() == expected,
            'registry support manifest digest mismatch: ' + role,
        )

        print('PASS: exact support registry manifest', role, expected)


def create(args):
    verify_tag(args.tag, args.commit)
    require(bool(REPO.fullmatch(args.repository)), 'invalid repository')
    require(args.run_id.isdigit() and args.attempt.isdigit(), 'invalid run provenance')
    qualified = qualification_for_release(json.loads(Path(args.qualification).read_text()), args.commit, args.run_id, args.attempt)
    images = {}
    for role in ('backend', 'frontend'):
        digest = getattr(args, role)
        require(bool(DIGEST.fullmatch(digest)), 'invalid build output digest')
        repository = 'ghcr.io/'+args.repository+'/'+role
        ref = repository+'@'+digest
        # Only used on disposable GitHub runner; never invoked by reconciliation.
        subprocess.run(['docker', 'pull', '--platform', 'linux/amd64', ref], check=True, stdout=subprocess.DEVNULL)
        found = json.loads(run('docker', 'image', 'inspect', ref))[0]
        labels = found['Config'].get('Labels') or {}
        require(ref in found.get('RepoDigests', []), 'registry digest mismatch')
        require(found['Os']+'/'+found['Architecture'] == 'linux/amd64', 'wrong image architecture')
        for key, expected in {'org.opencontainers.image.revision': args.commit,
                              'org.opencontainers.image.version': args.tag,
                              'org.opencontainers.image.source': 'https://github.com/'+args.repository,
                              'io.homecloud.role': role, 'io.homecloud.pair': args.commit}.items():
            require(labels.get(key) == expected, 'registry label mismatch: '+key)
        proof = provenance.verify(provenance.Registry(args.repository+'/'+role), digest, role,
                                  args.commit, args.repository, args.tag)
        require(proof['platform_digest'] == qualified['runtime'][role]['platform_digest'], 'published/qualified runtime mismatch')
        images[role] = dict(repository=repository, digest=digest, revision=args.commit,
                            version=args.tag, platform='linux/amd64', provenance_verification=proof)
    files = [ROOT/name for name in SOURCE_PATHS]
    files += sorted((ROOT/'backend/src/migrations').glob('*.ts'))
    migrations = [re.search(r'export class ([A-Za-z0-9]+)', p.read_text()).group(1)
                  for p in sorted((ROOT/'backend/src/migrations').glob('*.ts'))]
    manifest = dict(format='homecloud-ci-candidate-v1', repository=args.repository,
                    tag=args.tag, tag_object=git('rev-parse', 'refs/tags/'+args.tag), commit=args.commit, stage='D5.1', images=images,
                    base_images=json.loads((ROOT/'scripts/ci/images.lock.json').read_text()),
                    source_files={str(p.relative_to(ROOT)): file_hash(p) for p in files},
                    schema_migrations=migrations,
                    ci=dict(status='success', run_id=args.run_id, attempt=args.attempt,
                            url='https://github.com/'+args.repository+'/actions/runs/'+args.run_id),
                    provenance='BuildKit mode=max v0.2 digest/subject/VCS/Dockerfile/base materials verified; unsigned',
                    production_qualification=qualified,
                    deployment_status='NOT_DEPLOYED')
    manifest['manifest_sha256'] = identity(manifest)
    shape(manifest)
    Path(args.output).write_text(json.dumps(manifest, indent=2, ensure_ascii=False)+'\n')
    print('PASS: remote digests, labels, platform and source contract')


def reconcile(args):
    # Snapshot supplied by operator only; no SSH, Docker API or live target access.
    mac_root = Path(getattr(args, 'mac_root', None) or ROOT).resolve()
    def mac_git(*command):
        return subprocess.check_output(['git', *command], cwd=mac_root, text=True, stderr=subprocess.PIPE,
                                       env={**os.environ, 'GIT_OPTIONAL_LOCKS': '0'}).strip()
    require(Path(mac_git('rev-parse', '--show-toplevel')).resolve() == mac_root, 'mac-root must be Git checkout root')
    mac = mac_git('rev-parse', 'HEAD')
    dirty = bool(mac_git('status', '--porcelain', '--untracked-files=normal', '--', '.', EXCLUDED))
    refs = dict(mac_root=str(mac_root), mac_branch=mac_git('branch', '--show-current'), mac_commit=mac, mac_dirty=dirty,
                github_commit=args.github_sha or 'UNKNOWN', release='UNKNOWN',
                deployment='UNKNOWN', evidence_mode='OFFLINE_SNAPSHOTS_NOT_LIVE_HEALTH', drift=[])
    if dirty:
        refs['drift'].append('Mac working tree contains changes')
    if args.github_sha:
        require(bool(SHA.fullmatch(args.github_sha)), 'invalid GitHub commit snapshot')
        if mac != args.github_sha:
            refs['drift'].append('Mac / GitHub commit differs')
    if args.manifest:
        candidate = json.loads(Path(args.manifest).read_text())
        if set(SOURCE_PATHS).issubset(candidate['source_files']):
            shape(candidate)
        else:
            historical_shape(candidate, mac_root)
        refs['release'] = dict(tag=candidate['tag'], commit=candidate['commit'], images=candidate['images'])
        if args.github_sha and candidate['commit'] != args.github_sha:
            refs['drift'].append('GitHub / release commit differs')
        if mac != candidate['commit']:
            refs['drift'].append('Mac / release commit differs')
    if args.deployment:
        deployment = json.loads(Path(args.deployment).read_text())
        require(bool(SHA.fullmatch(deployment['source_revision'])), 'invalid deployment source revision')
        require(isinstance(deployment['evidence'], str) and bool(deployment['evidence'].strip()), 'missing snapshot evidence')
        observed = deployment['observed_at']
        require(isinstance(observed, str), 'invalid observation date')
        if re.fullmatch(r'\d{4}-\d{2}-\d{2}', observed):
            date.fromisoformat(observed)  # Reported evidence may have day precision only.
        else:
            require(datetime.fromisoformat(observed.replace('Z', '+00:00')).tzinfo is not None, 'timestamp requires timezone')
        applied = deployment.get('applied_migrations')
        require(applied is None or (isinstance(applied, list) and all(isinstance(x, str) and x for x in applied)), 'invalid applied schema evidence')
        refs['deployment'] = deployment
        if args.github_sha and deployment['source_revision'] != args.github_sha:
            refs['drift'].append('GitHub / deployment source differs')
        if mac != deployment['source_revision']:
            refs['drift'].append('Mac / deployment source differs')
        if not deployment.get('images'):
            refs['drift'].append('Deployment digests UNKNOWN')
        if args.manifest:
            if deployment['source_revision'] != candidate['commit']:
                refs['drift'].append('Release / deployment source differs')
            expected = {role: x['repository']+'@'+x['digest'] for role, x in candidate['images'].items()}
            if deployment.get('images') != expected:
                refs['drift'].append('Deployment digests missing or differ')
        if not deployment.get('applied_migrations'):
            refs['drift'].append('Applied migrations UNKNOWN')
        elif args.manifest and sorted(deployment['applied_migrations']) != sorted(candidate['schema_migrations']):
            refs['drift'].append('Applied migrations / release schema differs')
    print(json.dumps(refs, indent=2, ensure_ascii=False))
    return 2 if refs['drift'] or any(refs[x] == 'UNKNOWN' for x in ('github_commit', 'release', 'deployment')) else 0


def main():
    parser = argparse.ArgumentParser()
    subs = parser.add_subparsers(dest='command', required=True)
    verify = subs.add_parser('verify-tag')
    verify.add_argument('--tag', required=True)
    verify.add_argument('--commit', required=True)
    make = subs.add_parser('create')
    for name in ('tag', 'commit', 'repository', 'backend', 'frontend', 'run-id', 'attempt', 'output', 'qualification'):
        make.add_argument('--'+name, required=True)
    qualified = subs.add_parser('verify-qualified')
    for name in ('qualification', 'commit', 'tag', 'repository', 'backend-archive', 'frontend-archive',
                 'backend-proof', 'frontend-proof', 'run-id', 'attempt'):
        qualified.add_argument('--'+name, required=True)
    drift = subs.add_parser('reconcile')
    for name in ('github-sha', 'manifest', 'deployment', 'mac-root'):
        drift.add_argument('--'+name)
    sign = subs.add_parser('sign-lock')
    for name in ('lock', 'signature', 'public-key'):
        sign.add_argument('--'+name, required=True)
    check = subs.add_parser('verify-lock-sig')
    for name in ('lock', 'signature', 'public-key'):
        check.add_argument('--'+name, required=True)
    args = parser.parse_args()
    if args.command == 'verify-tag':
        verify_tag(args.tag, args.commit)
        print('PASS: annotated tag / commit / checkout')
    elif args.command == 'create':
        create(args)
    elif args.command == 'verify-qualified':
        verify_qualified(args)
    elif args.command == 'sign-lock':
        sign_lock(args)
    elif args.command == 'verify-lock-sig':
        verify_lock_sig(args)
    else:
        return reconcile(args)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError, json.JSONDecodeError) as error:
        # Do not print subprocess output, environments or credential material.
        print('BLOCKED: '+str(error) if isinstance(error, ValueError) else 'BLOCKED: invalid or unavailable evidence', file=sys.stderr)
        sys.exit(1)
