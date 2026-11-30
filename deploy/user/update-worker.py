#!/usr/bin/python3 -IS
"""HomeCloud user-channel update worker (release).

Root-owned host worker installed by deploy/user/install.sh to
/usr/local/sbin/homecloud-user-update. Trust model: the worker itself is a
bootstrap-installed anchor; every update is trusted ONLY through the Ed25519
release signature (deploy/user/release-public.b64, installed at
/etc/homecloud/release-public.b64). The backend container never dictates
bytes: it only drops a 64-hex manifest identity into the inbox, and this
worker re-downloads and re-verifies the release independently.

Modes:
  install  — consume one inbox request and apply the signed release;
  archive  — rotate a terminal receipt (INSTALLED / STOP) to restore NO_JOB.

Failure model: any refusal before the image reference switch is a retryable
STOP (PREPARATION). After the switch the worker rolls back to the previous
references; a failed rollback is MANUAL_RECOVERY_REQUIRED.
"""
import argparse
import base64
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import urllib.request
import urllib.error
import ssl
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta

CONFIG_PATH = Path('/etc/homecloud/update-worker.json')
PUBLIC_KEY_PATH = Path('/etc/homecloud/release-public.b64')
TOKEN_PATH = Path('/etc/homecloud/github-token')
BASE_DIR = Path('/var/lib/homecloud-update')
ROOT_UID = 0
ROOT_GID = 0
BACKEND_UID = 1001
GID = 65533
HASH = re.compile(r'[a-f0-9]{64}\Z')
SHA = re.compile(r'[a-f0-9]{40}\Z')
DIGEST = re.compile(r'sha256:[a-f0-9]{64}\Z')
TAG = re.compile(r'v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-beta\.([1-9][0-9]*))?\Z')
BASE64 = re.compile(r'[A-Za-z0-9+/=]+\Z')
STATUS_FORMAT = 'homecloud-update-status-v1'
REQUEST_FORMAT = 'homecloud-update-request-v1'
STALE_MINUTES = 30
MAX_BODY = 2 * 1024 * 1024
ASSET_HOSTS = ('release-assets.githubusercontent.com', 'objects.githubusercontent.com')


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
INSTALLER_ONLY_PATHS = ('deploy/user/bootstrap.py', 'deploy/user/bootstrap.sh', 'deploy/user/generate.py', 'deploy/user/install.sh', 'deploy/user/probe.py')
RELEASE_EVIDENCE_DIR = '.homecloud-release'
RELEASE_COMPOSE_FILES = (
    'docker-compose.yml',
    'docker-compose.production.yml',
    'docker-compose.production-updates.yml',
)


class Refusal(Exception):
    """Pre-transaction refusal: no mutation happened, the attempt is retryable."""

    def __init__(self, reason, phase='PREPARATION'):
        super().__init__(reason)
        self.phase = phase


class RecoveryRequired(Exception):
    """Post-mutation failure: manual operator review is required."""


class Deps:
    """Injectable side effects; tests replace them, production uses real ones."""

    def run(self, args, **kwargs):
        return subprocess.run(args, capture_output=True, timeout=kwargs.get('timeout', 600),
                              env=kwargs.get('env'), check=False)

    def http_get(self, url, headers=None):
        request = urllib.request.Request(url, headers=headers or {})
        opener = urllib.request.build_opener(NoRedirect())
        try:
            with opener.open(request, timeout=15) as response:
                body = response.read(MAX_BODY + 1)
                return response.status, dict(response.headers), body
        except urllib.error.HTTPError as error:
            return error.code, dict(error.headers), error.read(MAX_BODY + 1)

    def now(self):
        return datetime.now(timezone.utc)

    def smoke_get(self, url, host_header):
        context = ssl.create_default_context()
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
        request = urllib.request.Request(url, headers={'Host': host_header})
        try:
            opener = urllib.request.build_opener(
                NoRedirect(),
                urllib.request.HTTPSHandler(context=context),
            )
            with opener.open(request, timeout=15) as response:
                return response.status
        except urllib.error.HTTPError as error:
            return error.code


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def require(condition, reason, phase='PREPARATION'):
    if not condition:
        raise Refusal(reason, phase)


def fsync_dir(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def publish_status(identity, status, phase, deps):
    value = {'format': STATUS_FORMAT, 'status': status, 'manifestSha256': identity,
             'phase': phase, 'updatedAt': deps.now().isoformat()}
    descriptor, tmp = tempfile.mkstemp(prefix='.status-', dir=str(BASE_DIR / 'status'))
    try:
        with os.fdopen(descriptor, 'w') as stream:
            os.fchmod(stream.fileno(), 0o640)
            os.fchown(stream.fileno(), ROOT_UID, GID)
            json.dump(value, stream, sort_keys=True, separators=(',', ':'))
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, BASE_DIR / 'status' / 'current.json')
        fsync_dir(BASE_DIR / 'status')
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def read_json_root(path, mode, gid, limit=65536, links=(1,)):
    descriptor = os.open(
        path,
        os.O_RDONLY | os.O_NOFOLLOW
        | os.O_CLOEXEC | os.O_NONBLOCK,
    )
    try:
        info = os.fstat(descriptor)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == ROOT_UID and
                info.st_gid == gid and stat.S_IMODE(info.st_mode) == mode and
                info.st_nlink in links and 0 < info.st_size <= limit, 'unsafe file: ' + str(path))
        value = json.loads(os.read(descriptor, limit + 1))
        require(type(value) is dict, 'invalid JSON object: ' + str(path))
        return value
    finally:
        os.close(descriptor)


def load_config():
    config = read_json_root(CONFIG_PATH, 0o600, ROOT_GID)
    require(config.get('format') == 'homecloud-user-update-worker-v1', 'invalid worker config')
    for key in ('compose_project_dir', 'runtime_env', 'docker_config'):
        value = config.get(key)
        require(type(value) is str and value.startswith('/') and '..' not in value,
                'invalid worker config: ' + key)
    require(config['docker_config'] == str(CONFIG_PATH.parent / 'docker'),
            'invalid worker Docker authority')
    host = config.get('public_host')
    require(type(host) is str and bool(host), 'invalid worker config: public_host')
    port = config.get('https_port')
    require(type(port) is int and 1 <= port <= 65535, 'invalid worker config: https_port')
    repositories = config.get('repositories')
    require(type(repositories) is list and repositories and
            all(type(item) is str and re.fullmatch(r'[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9_.-]*', item)
                for item in repositories), 'invalid worker config: repositories')
    token = ''
    if TOKEN_PATH.exists() and not TOKEN_PATH.is_symlink():
        info = TOKEN_PATH.stat()
        require(info.st_uid == ROOT_UID and stat.S_IMODE(info.st_mode) == 0o600,
                'unsafe github token file')
        token = TOKEN_PATH.read_text().strip()
        require(len(token) <= 256 and '\n' not in token, 'invalid github token file')
    config['github_token'] = token
    return config


def read_request():
    path = BASE_DIR / 'inbox' / 'request.json'
    descriptor = os.open(
        path,
        os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
    )
    try:
        info = os.fstat(descriptor)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == BACKEND_UID and info.st_gid == GID and
                stat.S_IMODE(info.st_mode) == 0o600 and 1 <= info.st_nlink <= 2 and
                0 < info.st_size <= 512, 'unsafe inbox request')
        item = json.loads(os.read(descriptor, 513))
    finally:
        os.close(descriptor)
    require(type(item) is dict and set(item) == {'format', 'channel', 'manifestSha256'} and
            item['format'] == REQUEST_FORMAT and item['channel'] == 'release' and
            type(item['manifestSha256']) is str and HASH.fullmatch(item['manifestSha256']),
            'invalid release request')
    return item['manifestSha256']


def acquire_private_lock(path):
    """Acquire a persistent root-owned lock without following symlinks."""
    require(path.is_absolute(), 'lock path must be absolute')
    parent = path.parent
    require(parent.resolve(strict=True) == parent,
            'noncanonical lock directory')

    verify_deployment_parents(parent)
    verify_deployment_directory(parent)

    descriptor = os.open(
        path,
        os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW
        | os.O_NONBLOCK | os.O_CLOEXEC,
        0o600,
    )

    def verify_identity():
        opened = os.fstat(descriptor)
        visible = path.lstat()

        require(
            stat.S_ISREG(opened.st_mode)
            and opened.st_uid == ROOT_UID
            and opened.st_gid == ROOT_GID
            and opened.st_nlink == 1
            and stat.S_IMODE(opened.st_mode) == 0o600
            and (opened.st_dev, opened.st_ino)
                == (visible.st_dev, visible.st_ino),
            'unsafe operation lock: ' + str(path),
        )

    try:
        verify_identity()
        fcntl.flock(
            descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB
        )
        verify_identity()
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def acquire_lock():
    """Keep the existing updater-specific lock."""
    return acquire_private_lock(
        BASE_DIR / 'status' / 'install.lock'
    )


def acquire_release_operation_lock():
    """Coordinate with the existing RELEASE backup/restore lock."""
    root = CONFIG_PATH.parent / 'maintenance'

    verify_deployment_parents(root)
    verify_deployment_directory(root)

    info = root.lstat()
    require(
        info.st_uid == ROOT_UID
        and info.st_gid == ROOT_GID
        and stat.S_IMODE(info.st_mode) == 0o711,
        'unsafe RELEASE maintenance directory',
    )

    return acquire_private_lock(
        root / 'release-operation.lock'
    )


def acquire_operation_locks():
    """Global operation lock always precedes the updater lock."""
    shared = acquire_release_operation_lock()

    try:
        local = acquire_lock()
    except BaseException:
        os.close(shared)
        raise

    return shared, local


def release_operation_locks(descriptors):
    shared, local = descriptors

    try:
        os.close(local)
    finally:
        os.close(shared)


def assert_no_foreign_operation():
    """Reject unfinished maintenance while holding both locks."""
    root = CONFIG_PATH.parent / 'maintenance'

    verify_deployment_parents(root)
    verify_deployment_directory(root)

    require(
        root.resolve(strict=True) == root,
        'noncanonical RELEASE maintenance directory',
    )

    info = root.lstat()

    require(
        info.st_uid == ROOT_UID
        and info.st_gid == ROOT_GID
        and stat.S_IMODE(info.st_mode) == 0o711,
        'unsafe RELEASE maintenance directory',
    )

    blocked = {
        'maintenance.inhibit',
        'restore.pending.json',
        'postgres-transition.pending.json',
    }

    for name in os.listdir(root):
        require(
            name not in blocked
            and not name.startswith('restore-migration.'),
            'unfinished maintenance requires operator review',
        )


def github_headers(config, accept):
    headers = {'Accept': accept, 'X-GitHub-Api-Version': '2022-11-28'}
    token = config.get('github_token', '')
    if token:
        headers['Authorization'] = 'Bearer ' + token
    return headers


def github_get(config, deps, url_or_path, accept='application/vnd.github+json'):
    urls = [url_or_path] if url_or_path.startswith('https://') else [
        'https://api.github.com/repos/' + repo + url_or_path for repo in config['repositories']]
    last_error = None
    for url in urls:
        try:
            status, headers, body = deps.http_get(url, github_headers(config, accept))
            if status == 302 and accept == 'application/octet-stream':
                location = headers.get('location') or headers.get('Location') or ''
                host = urllib.request.urlparse(location).hostname if location else ''
                require(urllib.request.urlparse(location).scheme == 'https' and host in ASSET_HOSTS,
                        'unexpected asset redirect')
                status, headers, body = deps.http_get(location, None)
            require(status == 200 and len(body) <= MAX_BODY, 'GitHub unavailable')
            return body
        except Exception as error:  # try the next repository name
            last_error = error
    raise Refusal('GitHub fetch failed: ' + str(last_error)[:120], 'FETCH_MANIFEST')


def canonical(value):
    """Byte-compatible with release.py identity(): sorted keys, tight separators."""
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True)


def load_public_key():
    text = PUBLIC_KEY_PATH.read_text().strip()
    require(bool(BASE64.fullmatch(text)), 'invalid release public key')
    return base64.b64decode(text, validate=True)


def verify_signature(payload, signature_b64, public_der, deps):
    signature = base64.b64decode(signature_b64.strip(), validate=True)
    require(len(signature) == 64, 'invalid Ed25519 signature length')
    openssl = os.environ.get('HOMECLOUD_OPENSSL', 'openssl')
    with tempfile.TemporaryDirectory() as directory:
        key_path = Path(directory) / 'public.der'
        sig_path = Path(directory) / 'signature.bin'
        msg_path = Path(directory) / 'payload.bin'
        key_path.write_bytes(public_der)
        sig_path.write_bytes(signature)
        msg_path.write_bytes(payload)
        result = deps.run([openssl, 'pkeyutl', '-verify', '-pubin', '-inkey', str(key_path),
                           '-keyform', 'DER', '-rawin', '-in', str(msg_path),
                           '-sigfile', str(sig_path)])
    require(result.returncode == 0, 'release signature does not verify')


def parse_asset_url(config, item):
    """Return the asset API URL only for expected release asset names."""
    require(type(item) is dict and type(item.get('name')) is str and
            type(item.get('url')) is str, 'invalid release asset')
    for repo in config['repositories']:
        prefix = 'https://api.github.com/repos/' + repo + '/releases/assets/'
        if item['url'].startswith(prefix) and re.fullmatch(r'[0-9]+', item['url'][len(prefix):]):
            return item['url']
    raise Refusal('unexpected asset URL', 'FETCH_MANIFEST')


def iter_signed_locks(config, deps, public_der):
    """Yield (lock, lock_bytes) for every non-draft release whose lock asset
    pair verifies against the release key. A bad signature fails the whole
    scan closed — never skipped."""
    body = github_get(config, deps, '/releases?per_page=20')
    releases = json.loads(body)
    require(type(releases) is list, 'invalid releases response')
    for release in releases:
        if not type(release) is dict or release.get('draft') is not False:
            continue
        if type(release.get('tag_name')) is not str or not TAG.fullmatch(release['tag_name']):
            continue
        assets = release.get('assets')
        require(type(assets) is list, 'published release lacks signature assets')
        by_name = {}
        for item in assets:
            if type(item) is dict and item.get('name') in ('release-lock.json', 'release-lock.json.sig'):
                try:
                    by_name[item['name']] = parse_asset_url(config, item)
                except Refusal:
                    break
        require(set(by_name) == {'release-lock.json', 'release-lock.json.sig'},
                'published release lacks signature assets')
        lock_bytes = github_get(config, deps, by_name['release-lock.json'], 'application/octet-stream')
        sig_bytes = github_get(config, deps, by_name['release-lock.json.sig'], 'application/octet-stream')
        verify_signature(lock_bytes, sig_bytes.decode(), public_der, deps)
        lock = json.loads(lock_bytes)
        require(type(lock) is dict, 'invalid release lock')
        yield lock, lock_bytes


def discover_lock(identity, config, deps, public_der):
    """Find the release whose signed lock matches the requested identity."""
    for lock, lock_bytes in iter_signed_locks(config, deps, public_der):
        manifest = dict(lock)
        if manifest.pop('manifest_sha256', None) != identity or \
                hashlib.sha256(canonical(manifest).encode()).hexdigest() != identity:
            continue  # другая версия — ищем запрошенную дальше по списку
        validate_lock(lock)
        return lock, lock_bytes
    raise Refusal('no signed release matches the requested identity', 'FETCH_MANIFEST')


def discover_lock_by_images(backend_ref, frontend_ref, config, deps, public_der):
    """Find the signed release whose image references match the installed ones."""
    for lock, lock_bytes in iter_signed_locks(config, deps, public_der):
        images = lock.get('images')
        if type(images) is not dict:
            continue
        refs = {}
        for role in ('backend', 'frontend'):
            image = images.get(role)
            if type(image) is not dict:
                break
            refs[role] = str(image.get('repository')) + '@' + str(image.get('digest'))
        if len(refs) != 2:
            continue
        if refs['backend'] == backend_ref and refs['frontend'] == frontend_ref:
            validate_lock(lock)
            return lock, lock_bytes
    raise Refusal('no signed release matches the installed images', 'BOOTSTRAP')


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
        ('runtime', {'backend', 'frontend', 'postgres', 'ingress'}),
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


def validate_lock(lock):
    require(
        type(lock) is dict
        and lock.get('format') == 'homecloud-ci-candidate-v1'
        and type(lock.get('tag')) is str
        and TAG.fullmatch(lock['tag'])
        and type(lock.get('commit')) is str
        and SHA.fullmatch(lock['commit'])
        and type(lock.get('tag_object')) is str
        and SHA.fullmatch(lock['tag_object'])
        and lock.get('deployment_status') == 'NOT_DEPLOYED',
        'invalid release lock shape',
    )

    repository = lock.get('repository')
    require(type(repository) is str and re.fullmatch(
        r'[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9_.-]*',
        repository), 'invalid release repository')

    ci = lock.get('ci')
    require(type(ci) is dict
            and ci.get('status') == 'success'
            and type(ci.get('run_id')) is str
            and ci['run_id'].isdigit()
            and type(ci.get('attempt')) is str
            and ci['attempt'].isdigit()
            and ci.get('url') == (
                'https://github.com/' + repository
                + '/actions/runs/' + ci['run_id']),
            'invalid release CI identity')

    qualification = lock.get('production_qualification')

    require(
        type(qualification) is dict
        and qualification.get('format') in (
            'homecloud-production-qualification-v2',
            QUALIFICATION_V3_FORMAT,
        )
        and qualification.get('status') == 'PASS'
        and qualification.get('coverage') == 'COVERED'
        and qualification.get('qualification_profile') == 'release'
        and qualification.get('source_commit') == lock['commit']
        and type(qualification.get('ci')) is dict
        and qualification['ci'].get('run_id') == ci['run_id']
        and qualification['ci'].get('attempt') == ci['attempt'],
        'release qualification required',
    )

    migrations = lock.get('schema_migrations')

    require(
        type(migrations) is list and migrations
        and all(type(item) is str and
                re.fullmatch(r'[A-Za-z0-9]+', item)
                for item in migrations)
        and len(set(migrations)) == len(migrations),
        'invalid schema migration contract',
    )

    images = lock.get('images')

    require(type(images) is dict
            and set(images) == {'backend', 'frontend'},
            'invalid image pair')

    for role in ('backend', 'frontend'):
        image = images[role]

        require(
            type(image) is dict
            and image.get('repository') ==
                'ghcr.io/' + repository + '/' + role
            and type(image.get('digest')) is str
            and DIGEST.fullmatch(image['digest'])
            and image.get('revision') == lock['commit']
            and image.get('version') == lock['tag']
            and image.get('platform') == 'linux/amd64',
            'invalid image entry: ' + role,
        )

        proof = image.get('provenance_verification')

        require(
            type(proof) is dict
            and proof.get('index_digest') == image['digest']
            and proof.get('verified') ==
                'DIGEST_SUBJECT_VCS_DOCKERFILE_ARGS_BASE_MATERIALS',
            'invalid image provenance: ' + role,
        )

    if qualification['format'] == QUALIFICATION_V3_FORMAT:
        qualification_v3(
            qualification, lock['commit'],
            ci['run_id'], ci['attempt'],
        )

        for role in ('backend', 'frontend'):
            image = images[role]
            proof = image['provenance_verification']

            require(
                type(proof.get('platform_digest')) is str
                and DIGEST.fullmatch(proof['platform_digest'])
                and proof['platform_digest'] ==
                    qualification['runtime'][role]['platform_digest']
                and type(proof.get('statement_digest')) is str
                and DIGEST.fullmatch(proof['statement_digest'])
                and proof.get('commit') == lock['commit']
                and proof.get('version') == lock['tag']
                and proof.get('repository') == image['repository']
                and proof.get('signature') == 'UNSIGNED',
                'invalid v3 qualified runtime: ' + role,
            )

    body = dict(lock)
    identity = body.pop('manifest_sha256', None)

    require(
        identity == hashlib.sha256(
            canonical(body).encode()).hexdigest(),
        'invalid release manifest identity',
    )


def version_key(tag):
    match = TAG.fullmatch(tag)
    major, minor, patch, beta = match.groups()
    return (int(major), int(minor), int(patch), 1 if beta is None else 0, int(beta or 0))


def migration_hashes(lock):
    sources = lock.get('source_files')

    require(type(sources) is dict,
            'missing migration source contract')

    hashes = {
        name: value for name, value in sources.items()
        if type(name) is str
        and re.fullmatch(r'backend/src/migrations/[^/]+[.]ts', name)
    }

    require(
        len(hashes) == len(lock['schema_migrations'])
        and bool(hashes)
        and all(type(value) is str and HASH.fullmatch(value)
                for value in hashes.values()),
        'incomplete migration source hashes',
    )

    return hashes


def installed_lock_path():
    return BASE_DIR / 'status' / 'installed-lock.json'


def read_installed_lock():
    path = installed_lock_path()

    require(path.exists() or path.is_symlink(),
            'no installed release lock; updates are not bootstrapped')

    descriptor = os.open(
        path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)

    with os.fdopen(descriptor, 'rb') as stream:
        info = os.fstat(stream.fileno())

        require(
            stat.S_ISREG(info.st_mode)
            and info.st_uid == ROOT_UID
            and info.st_gid == GID
            and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == 0o640
            and 0 < info.st_size <= MAX_BODY,
            'unsafe installed lock',
        )

        payload = stream.read(MAX_BODY + 1)

    require(len(payload) <= MAX_BODY, 'installed lock too large')

    installed = json.loads(payload)
    validate_lock(installed)

    return installed, payload


def check_installed(lock):
    installed, payload = read_installed_lock()

    require(installed['commit'] != lock['commit'],
            'candidate is the installed version')

    require(version_key(lock['tag']) > version_key(installed['tag']),
            'candidate is not newer than installed')

    require(sorted(lock['schema_migrations'])
            == sorted(installed['schema_migrations']),
            'schema migrations differ; automatic update refused')

    require(migration_hashes(lock) == migration_hashes(installed),
            'migration contents differ; automatic update refused')

    return installed, payload


def verify_deployment_directory(path, evidence=False):
    info = path.lstat()
    mode = stat.S_IMODE(info.st_mode)

    require(
        stat.S_ISDIR(info.st_mode)
        and info.st_uid == ROOT_UID
        and not mode & 0o7022
        and mode & 0o700 == 0o700,
        'unsafe deployment directory: ' + str(path),
    )

    if evidence:
        require(mode == 0o700, 'unsafe release evidence directory')

    if hasattr(os, 'listxattr'):
        require(not any(
            attr in ('system.posix_acl_access',
                     'system.posix_acl_default')
            for attr in os.listxattr(path, follow_symlinks=False)
        ), 'unsafe deployment directory ACL')


def verify_deployment_parents(root):
    require(root.is_absolute() and '..' not in root.parts,
            'invalid deployment root')

    for parent in reversed(root.parents):
        verify_deployment_directory(parent)


def read_deployment_file(path, mode):
    descriptor = os.open(
        path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)

    with os.fdopen(descriptor, 'rb') as stream:
        info = os.fstat(stream.fileno())

        require(
            stat.S_ISREG(info.st_mode)
            and info.st_uid == ROOT_UID
            and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == mode
            and info.st_size <= MAX_BODY,
            'unsafe deployment file: ' + str(path),
        )

        if hasattr(os, 'listxattr'):
            require(not any(
                attr in ('system.posix_acl_access',
                         'system.posix_acl_default')
                for attr in os.listxattr(path, follow_symlinks=False)
            ), 'unsafe deployment file ACL')

        data = stream.read(MAX_BODY + 1)

        require(len(data) <= MAX_BODY, 'deployment file too large')
        return data


def deployment_hashes(lock):
    sources = lock.get('source_files')

    require(type(sources) is dict, 'missing deployment source contract')

    result = {}

    for name in USER_DEPLOYMENT_PATHS:
        digest = sources.get(name)

        require(
            type(digest) is str and HASH.fullmatch(digest),
            'missing deployment hash: ' + name,
        )

        result[name] = digest

    return result


def verify_local_deployment(config, deps, public_der):
    """Verify the original installation proof without importing repo code."""
    try:
        root = Path(config['compose_project_dir'])

        require(str(root) == config['compose_project_dir'],
                'noncanonical deployment path')

        require(tuple(config.get(
            'compose_files', RELEASE_COMPOSE_FILES
        )) == RELEASE_COMPOSE_FILES, 'unexpected compose files')

        verify_deployment_parents(root)
        verify_deployment_directory(root)

        files = {
            name: 0o755 if name.endswith('.sh') else 0o644
            for name in USER_DEPLOYMENT_PATHS
        }

        lock_name = RELEASE_EVIDENCE_DIR + '/release-lock.json'
        sig_name = RELEASE_EVIDENCE_DIR + '/release-lock.json.sig'

        files[lock_name] = 0o600
        files[sig_name] = 0o600

        directories = {
            str(parent)
            for name in files
            for parent in Path(name).parents
            if str(parent) != '.'
        }

        found = {}
        found_dirs = set()
        pending = [root]

        while pending:
            directory = pending.pop()

            for target in directory.iterdir():
                name = str(target.relative_to(root))

                if name in files:
                    found[name] = read_deployment_file(
                        target, files[name])

                elif name in directories:
                    verify_deployment_directory(
                        target, evidence=name == RELEASE_EVIDENCE_DIR)

                    found_dirs.add(name)
                    pending.append(target)

                else:
                    raise Refusal(
                        'unexpected deployment path: ' + name)

        require(set(found) == set(files)
                and found_dirs == directories,
                'incomplete local deployment')

        payload = found[lock_name]

        verify_signature(
            payload,
            found[sig_name].decode('ascii'),
            public_der,
            deps,
        )

        lock = json.loads(payload)

        require(type(lock) is dict, 'invalid deployment lock')
        validate_lock(lock)

        identity = dict(lock)
        claimed = identity.pop('manifest_sha256', None)

        require(
            claimed == hashlib.sha256(
                canonical(identity).encode()).hexdigest(),
            'invalid deployment manifest identity',
        )

        for name, digest in deployment_hashes(lock).items():
            require(
                hashlib.sha256(found[name]).hexdigest() == digest,
                'local deployment hash mismatch: ' + name,
            )

        return lock, payload

    except (OSError, ValueError, TypeError, KeyError,
            AttributeError, subprocess.SubprocessError) as error:
        raise Refusal('local deployment verification failed: ' + str(error))


def check_deployment_compatibility(original, candidate):
    """This worker can update images, not the host deployment itself."""
    current = deployment_hashes(original)
    proposed = deployment_hashes(candidate)

    for name in USER_DEPLOYMENT_PATHS:
        if name not in INSTALLER_ONLY_PATHS:
            require(
                current[name] == proposed[name],
                'manual deployment update required: ' + name,
            )

    for role in ('backend', 'frontend'):
        require(
            original['images'][role]['repository']
            == candidate['images'][role]['repository'],
            'candidate image repository differs from installation',
        )


def verify_registry(lock, config, deps):
    for role in ('backend', 'frontend'):
        image = lock['images'][role]
        repository = image['repository'][len('ghcr.io/'):]
        scope = 'repository:' + repository + ':pull'
        status, _, grant_body = deps.http_get(
            'https://ghcr.io/token?service=ghcr.io&scope=' + urllib.request.quote(scope), None)
        require(status == 200, 'registry token unavailable')
        grant = json.loads(grant_body)
        require(type(grant) is dict and type(grant.get('token')) is str, 'invalid registry token')
        status, headers, _ = deps.http_get(
            'https://ghcr.io/v2/' + repository + '/manifests/' + image['digest'],
            {'Authorization': 'Bearer ' + grant['token'],
             'Accept': 'application/vnd.oci.image.index.v1+json, application.docker.distribution.manifest.list.v2+json'})
        digest = headers.get('docker-content-digest') or headers.get('Docker-Content-Digest') or ''
        require(status == 200 and digest == image['digest'], 'registry digest mismatch: ' + role)


def compose_env(config):
    return {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root'}


def compose_command(config, *args):
    base = ['docker', '--config', config['docker_config'],
            '--host', 'unix:///var/run/docker.sock',
            'compose', '--project-directory', config['compose_project_dir'],
            '--env-file', config['runtime_env']]
    for name in config.get('compose_files',
                           ['docker-compose.yml', 'docker-compose.production.yml',
                            'docker-compose.production-updates.yml']):
        base += ['-f', str(Path(config['compose_project_dir']) / name)]
    return base + list(args)


def compose(config, deps, *args):
    result = deps.run(compose_command(config, *args), env=compose_env(config), timeout=900)
    require(result.returncode == 0, 'compose failed: ' + ' '.join(args[:1]))


def env_path(config):
    return Path(config['runtime_env'])


def switch_images(config, lock):
    """Atomically point runtime.env at the candidate digests. Returns old refs."""
    path = env_path(config)
    original = path.read_bytes()
    require(len(original) <= 65536, 'runtime.env too large')
    lines = original.decode().splitlines(keepends=True)
    targets = {'RELEASE_BACKEND_IMAGE': lock['images']['backend']['repository'] + '@' + lock['images']['backend']['digest'],
               'RELEASE_FRONTEND_IMAGE': lock['images']['frontend']['repository'] + '@' + lock['images']['frontend']['digest']}
    previous = {}
    replaced = set()
    output = []
    for line in lines:
        key, sep, value = line.partition('=')
        if sep and key in targets:
            previous[key] = value.strip()
            output.append(key + '=' + targets[key] + '\n')
            replaced.add(key)
        else:
            output.append(line)
    require(replaced == set(targets), 'runtime.env lacks image references')
    require(all(DIGEST.fullmatch(item.partition('@')[2]) for item in previous.values()),
            'current image references are not digest-pinned')
    descriptor, tmp = tempfile.mkstemp(prefix='.runtime-env-', dir=str(path.parent))
    try:
        with os.fdopen(descriptor, 'w') as stream:
            os.fchmod(stream.fileno(), 0o600)
            os.fchown(stream.fileno(), ROOT_UID, ROOT_GID)
            stream.write(''.join(output))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
        fsync_dir(path.parent)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return previous


def restore_images(config, previous):
    path = env_path(config)
    lines = path.read_bytes().decode().splitlines(keepends=True)
    output = []
    for line in lines:
        key, sep, _ = line.partition('=')
        if sep and key in previous:
            output.append(key + '=' + previous[key] + '\n')
        else:
            output.append(line)
    descriptor, tmp = tempfile.mkstemp(prefix='.runtime-env-', dir=str(path.parent))
    try:
        with os.fdopen(descriptor, 'w') as stream:
            os.fchmod(stream.fileno(), 0o600)
            os.fchown(stream.fileno(), ROOT_UID, ROOT_GID)
            stream.write(''.join(output))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
        fsync_dir(path.parent)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def smoke(config, deps, lock):
    verify_running_images(config, deps, lock)
    verify_database_migrations(config, deps, lock)

    values = read_runtime_values(config)

    bind = ipaddress.IPv4Address(
        values.get('PUBLIC_BIND_IP', ''))

    address = '127.0.0.1' if bind.is_unspecified else str(bind)

    status = deps.smoke_get(
        'https://' + address + ':'
        + str(config['https_port']) + '/',
        config['public_host'],
    )

    require(status == 200, 'smoke HTTP ' + str(status))


def write_installed_lock(lock_bytes):
    path = BASE_DIR / 'status' / 'installed-lock.json'
    descriptor, tmp = tempfile.mkstemp(prefix='.installed-lock-', dir=str(BASE_DIR / 'status'))
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            os.fchmod(stream.fileno(), 0o640)
            os.fchown(stream.fileno(), ROOT_UID, GID)
            stream.write(lock_bytes)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
        fsync_dir(BASE_DIR / 'status')
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def journal_path():
    return BASE_DIR / 'status' / 'transaction.json'


def journal_exists():
    try:
        journal_path().lstat()
    except FileNotFoundError:
        return False

    return True


def create_journal(identity, previous_payload):
    require(not journal_exists(), 'unfinished transaction exists')

    entry = {
        'format': 'homecloud-update-transaction-v1',
        'candidate': identity,
        'previous_lock': base64.b64encode(
            previous_payload).decode('ascii'),
    }

    path = journal_path()
    descriptor, temporary = tempfile.mkstemp(
        prefix='.transaction-', dir=str(path.parent))

    try:
        with os.fdopen(descriptor, 'w') as stream:
            os.fchmod(stream.fileno(), 0o600)
            os.fchown(stream.fileno(), ROOT_UID, ROOT_GID)
            json.dump(entry, stream, separators=(',', ':'))
            stream.flush()
            os.fsync(stream.fileno())

        os.replace(temporary, path)
        fsync_dir(path.parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def read_journal():
    entry = read_json_root(
        journal_path(), 0o600, ROOT_GID,
        limit=3 * MAX_BODY)

    require(
        set(entry) == {'format', 'candidate', 'previous_lock'}
        and entry['format'] == 'homecloud-update-transaction-v1'
        and type(entry['candidate']) is str
        and HASH.fullmatch(entry['candidate'])
        and type(entry['previous_lock']) is str,
        'invalid update transaction journal',
    )

    payload = base64.b64decode(
        entry['previous_lock'], validate=True)

    require(0 < len(payload) <= MAX_BODY,
            'invalid previous lock size')

    previous = json.loads(payload)
    validate_lock(previous)

    return entry['candidate'], previous, payload


def clear_journal():
    path = journal_path()
    os.unlink(path)
    fsync_dir(path.parent)


def rollback_transaction(config, deps):
    identity, previous, payload = read_journal()

    try:
        publish_status(identity, 'RUNNING', 'ROLLBACK', deps)

        original, _ = verify_local_deployment(
            config, deps, load_public_key())

        check_deployment_compatibility(original, previous)

        refs = {
            'RELEASE_' + role.upper() + '_IMAGE': reference
            for role, reference in zip(
                ('backend', 'frontend'), lock_image_refs(previous))
        }

        restore_images(config, refs)
        assert_runtime_identity(config, previous)

        compose(config, deps, 'up', '-d', '--no-build',
                '--wait', '--wait-timeout', '300')

        smoke(config, deps, previous)

        write_installed_lock(payload)

        publish_status(identity, 'STOP', 'ROLLBACK', deps)

    except Exception:
        publish_status(
            identity, 'MANUAL_RECOVERY_REQUIRED', 'ROLLBACK', deps)

        # Preserve journal for operator recovery.
        raise RecoveryRequired('rollback failed; journal retained')

    clear_journal()


def recover_transaction(config, deps):
    if not journal_exists():
        return False

    identity, previous, _ = read_journal()

    status_path = BASE_DIR / 'status' / 'current.json'

    receipt = (
        read_json_root(status_path, 0o640, GID, 4096)
        if status_path.exists() else {}
    )

    status = receipt.get('status')

    if status == 'MANUAL_RECOVERY_REQUIRED':
        # Do not repeatedly mutate a failed recovery.
        return True

    if receipt.get('manifestSha256') == identity:
        if status in ('INSTALLED', 'STOP'):
            installed, _ = read_installed_lock()

            expected = (
                identity if status == 'INSTALLED'
                else previous['manifest_sha256']
            )

            require(installed['manifest_sha256'] == expected,
                    'terminal receipt differs from installed lock')

            assert_runtime_identity(config, installed)
            clear_journal()
            return True

    # No durable terminal receipt: restore the prior release,
    # even if candidate containers had already started.
    rollback_transaction(config, deps)
    return True


def install(deps):
    require(os.geteuid() == 0, 'requires root')
    config = load_config()
    lock_fds = acquire_operation_locks()
    try:
        assert_no_foreign_operation()

        if recover_transaction(config, deps):
            return

        status_path = BASE_DIR / 'status' / 'current.json'
        request_path = BASE_DIR / 'inbox' / 'request.json'
        if status_path.exists():
            # A saved receipt means the previous run never reached archival;
            # a fresh request is left untouched. A crashed run escalates.
            receipt = read_json_root(status_path, 0o640, GID, 4096)
            try:
                updated = datetime.fromisoformat(str(receipt.get('updatedAt')))
                stale = deps.now() - updated > timedelta(minutes=STALE_MINUTES)
            except (ValueError, TypeError):
                stale = True
            if receipt.get('status') in ('RUNNING', 'VALIDATION_REQUIRED') and stale:
                publish_status(str(receipt.get('manifestSha256')), 'MANUAL_RECOVERY_REQUIRED',
                               'STALE_RUN', deps)
            return
        if not request_path.exists():
            return
        identity = read_request()
        publish_status(identity, 'VALIDATION_REQUIRED', None, deps)
        os.unlink(request_path)
        fsync_dir(BASE_DIR / 'inbox')
        try:
            public_der = load_public_key()
            publish_status(identity, 'RUNNING', 'VERIFY_TRUST', deps)
            publish_status(identity, 'RUNNING', 'FETCH_MANIFEST', deps)
            lock, lock_bytes = discover_lock(identity, config, deps, public_der)
            installed, previous_payload = check_installed(lock)

            deployment_lock, _ = verify_local_deployment(
                config, deps, public_der)

            check_deployment_compatibility(deployment_lock, installed)
            check_deployment_compatibility(deployment_lock, lock)

            verify_running_images(config, deps, installed)
            verify_database_migrations(config, deps, installed)

            publish_status(identity, 'RUNNING', 'VERIFY_IMAGES', deps)
            verify_registry(lock, config, deps)

        except Exception as error:
            publish_status(identity, 'STOP', 'PREPARATION', deps)

            if isinstance(error, Refusal):
                raise

            raise Refusal('update preparation failed') from error

        # The previous identity must be durable BEFORE any mutation.
        create_journal(identity, previous_payload)

        try:
            publish_status(identity, 'RUNNING', 'WRITE_REFS', deps)
            switch_images(config, lock)

            compose(config, deps, 'pull', 'backend', 'frontend')

            publish_status(identity, 'RUNNING', 'START_SERVICES', deps)
            compose(config, deps, 'up', '-d', '--no-build',
                    '--wait', '--wait-timeout', '300')

            publish_status(identity, 'RUNNING', 'SMOKE', deps)
            smoke(config, deps, lock)

            write_installed_lock(lock_bytes)

        except Exception as error:
            rollback_transaction(config, deps)
            raise RecoveryRequired(
                'update failed; previous release restored') from error

        # Terminal receipt is the commit marker. A crash before it
        # triggers rollback; a crash after it only clears the journal.
        publish_status(identity, 'INSTALLED', 'COMPLETE', deps)
        clear_journal()
    finally:
        release_operation_locks(lock_fds)


def read_runtime_values(config):
    raw = read_deployment_file(env_path(config), 0o600)

    require(len(raw) <= 65536, 'runtime.env too large')

    values = {}

    for line in raw.decode().splitlines():
        key, sep, value = line.partition('=')

        if not sep or key.startswith('#'):
            continue

        require(key not in values,
                'duplicate runtime environment key: ' + key)

        values[key] = value.strip()

    return values


def read_image_refs(config):
    values = read_runtime_values(config)

    refs = tuple(
        values.get('RELEASE_' + role.upper() + '_IMAGE', '')
        for role in ('backend', 'frontend')
    )

    require(all(DIGEST.fullmatch(ref.partition('@')[2])
                for ref in refs),
            'installed image references are not digest-pinned')

    return refs


def lock_image_refs(lock):
    return tuple(
        lock['images'][role]['repository'] + '@'
        + lock['images'][role]['digest']
        for role in ('backend', 'frontend')
    )


def assert_runtime_identity(config, lock):
    require(read_image_refs(config) == lock_image_refs(lock),
            'runtime image references differ from installed lock')


def check_output(config, deps, args):
    result = deps.run(
        args, env=compose_env(config), timeout=60)

    require(result.returncode == 0,
            'runtime verification command failed')

    output = result.stdout or b''

    if isinstance(output, bytes):
        output = output.decode('utf-8')

    require(len(output) <= 65536,
            'runtime verification output too large')

    return output.strip()


def verify_running_images(config, deps, lock):
    assert_runtime_identity(config, lock)

    for role, reference in zip(
        ('backend', 'frontend'), lock_image_refs(lock)
    ):
        container = check_output(
            config, deps, compose_command(
                config, 'ps', '-q', role))

        require(re.fullmatch(r'[a-f0-9]{64}', container),
                'expected exactly one running container: ' + role)

        base = compose_command(config)
        docker = base[:base.index('compose')]

        actual = check_output(
            config, deps,
            docker + [
                'inspect', '--format',
                '{{.Config.Image}} {{.State.Status}} {{.State.Health.Status}}',
                container,
            ],
        )

        require(actual == reference + ' running healthy',
                'unexpected running image or health: ' + role)


def verify_database_migrations(config, deps, lock):
    command = (
        'psql -X -v ON_ERROR_STOP=1 -At '
        '-U "$POSTGRES_USER" -d "$POSTGRES_DB" '
        '-c "SELECT name FROM public.migrations ORDER BY name"'
    )

    output = check_output(
        config, deps, compose_command(
            config, 'exec', '-T', 'db',
            'sh', '-ec', command,
        ),
    )

    actual = output.splitlines()

    require(sorted(actual) == sorted(lock['schema_migrations']),
            'actual database migrations differ from release lock')


def bootstrap(deps):
    """First-time binding: locate the signed release whose images are EXACTLY
    the installed ones and persist it as installed-lock.json. Refuses when a
    lock already exists or no published signed release matches — updates stay
    unavailable rather than guessing the deployment evidence."""
    require(os.geteuid() == 0, 'requires root')
    config = load_config()
    lock_fds = acquire_operation_locks()
    try:
        assert_no_foreign_operation()

        require(
            not journal_exists(),
            'unfinished updater transaction prevents bootstrap',
        )

        installed_path = BASE_DIR / 'status' / 'installed-lock.json'
        require(not installed_path.exists() and not installed_path.is_symlink(),
                'installed lock already exists')
        backend_ref, frontend_ref = read_image_refs(config)
        public_der = load_public_key()
        lock, lock_bytes = verify_local_deployment(
            config, deps, public_der)

        refs = tuple(
            lock['images'][role]['repository'] + '@'
            + lock['images'][role]['digest']
            for role in ('backend', 'frontend')
        )

        require(refs == (backend_ref, frontend_ref),
                'installed images differ from signed deployment')

        smoke(config, deps, lock)
        write_installed_lock(lock_bytes)
    finally:
        release_operation_locks(lock_fds)


def receipt_archive_name(receipt):
    identity = receipt['manifestSha256']
    suffix = hashlib.sha256(receipt['updatedAt'].encode()).hexdigest()[:16]
    return identity + '-' + suffix + '.json'


def create_marker(identity, archive_name):
    value = json.dumps({'manifestSha256': identity, 'archiveName': archive_name},
                       sort_keys=True).encode() + b'\n'
    status_dir = BASE_DIR / 'status'
    marker_path = status_dir / 'archiving.json'
    descriptor, temporary = tempfile.mkstemp(prefix='.archiving-', dir=status_dir)
    try:
        os.fchmod(descriptor, 0o640)
        os.fchown(descriptor, ROOT_UID, GID)
        remaining = memoryview(value)
        while remaining:
            written = os.write(descriptor, remaining)
            require(written > 0, 'archival marker write failed')
            remaining = remaining[written:]
        os.fsync(descriptor)
        os.close(descriptor)
        descriptor = -1
        require(not marker_path.exists(), 'archival marker already exists')
        os.replace(temporary, marker_path)
        fsync_dir(status_dir)
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        if os.path.exists(temporary):
            os.unlink(temporary)


def archive(deps):
    """Rotate a terminal receipt so the next self-service request is admitted.

    Marker protocol: archiving.json exists exactly while a receipt is mid-rotation;
    a crash leaves it behind and the next run resumes instead of guessing. While
    current.json is absent but the marker persists, the backend reports
    UNKNOWN_REQUIRES_REVIEW rather than NO_JOB.
    """
    require(os.geteuid() == 0, 'requires root')
    status_dir = BASE_DIR / 'status'
    status_path = status_dir / 'current.json'
    marker_path = status_dir / 'archiving.json'
    archive_dir = status_dir / 'archive'
    lock_fds = acquire_operation_locks()
    try:
        assert_no_foreign_operation()

        if journal_exists():
            recover_transaction(load_config(), deps)
            return

        if status_path.exists():
            current = read_json_root(
                status_path, 0o640, GID, 4096, (1, 2))

            if current.get('status') in (
                'RUNNING', 'VALIDATION_REQUIRED'
            ):
                try:
                    updated = datetime.fromisoformat(
                        current['updatedAt'])
                    stale = (
                        deps.now() - updated
                        > timedelta(minutes=STALE_MINUTES)
                    )
                except (ValueError, TypeError, KeyError):
                    stale = True

                if stale:
                    publish_status(
                        current['manifestSha256'],
                        'MANUAL_RECOVERY_REQUIRED',
                        'STALE_RUN', deps)
                    return

        if not status_path.exists():
            if not marker_path.exists():
                return
            marker = read_json_root(marker_path, 0o640, GID, 4096)
            identity = marker.get('manifestSha256')
            archive_name = marker.get('archiveName')
            require(set(marker) == {'manifestSha256', 'archiveName'} and
                    type(identity) is str and HASH.fullmatch(identity) and
                    type(archive_name) is str and
                    re.fullmatch(r'[a-f0-9]{64}-[a-f0-9]{16}\.json', archive_name),
                    'invalid archival marker')
            archived = read_json_root(archive_dir / archive_name, 0o640, GID, 4096)
            require(archived.get('manifestSha256') == identity, 'archived receipt differs from marker')
            os.unlink(marker_path)
            fsync_dir(status_dir)
            return
        receipt = read_json_root(status_path, 0o640, GID, 4096, (1, 2))
        require(set(receipt) == {'format', 'status', 'manifestSha256', 'phase', 'updatedAt'} and
                receipt['format'] == STATUS_FORMAT and
                receipt['status'] in ('INSTALLED', 'STOP') and
                type(receipt['manifestSha256']) is str and HASH.fullmatch(receipt['manifestSha256']) and
                type(receipt['updatedAt']) is str and len(receipt['updatedAt']) <= 64,
                'receipt is not archivable')
        require(not (BASE_DIR / 'inbox' / 'request.json').exists(), 'pending request blocks archival')
        info = os.lstat(status_path)
        archive_name = receipt_archive_name(receipt)
        if marker_path.exists():
            marker = read_json_root(marker_path, 0o640, GID, 4096)
            require(marker == {'manifestSha256': receipt['manifestSha256'],
                               'archiveName': archive_name}, 'conflicting archival marker')
        else:
            create_marker(receipt['manifestSha256'], archive_name)
        if not archive_dir.exists():
            archive_dir.mkdir(mode=0o700)
            fsync_dir(status_dir)
        require(archive_dir.is_dir() and not archive_dir.is_symlink(), 'unsafe archive directory')
        destination = archive_dir / archive_name
        if destination.exists():
            archived = os.lstat(destination)
            require((archived.st_dev, archived.st_ino) == (info.st_dev, info.st_ino) and
                    info.st_nlink == 2, 'archive destination occupied')
        else:
            require(info.st_nlink == 1, 'unaccounted hard link on receipt')
            os.link(status_path, destination, follow_symlinks=False)
            fsync_dir(archive_dir)
        os.unlink(status_path)
        fsync_dir(status_dir)
        os.unlink(marker_path)
        fsync_dir(status_dir)
    finally:
        release_operation_locks(lock_fds)


RECOVERY_RUNTIME_KEYS = frozenset((
    'COMPOSE_PROJECT_NAME',
    'DB_PASSWORD',
    'JWT_SECRET',
    'JWT_REFRESH_SECRET',
    'REDIS_PASSWORD',
    'PUBLIC_HOST',
    'PUBLIC_BIND_IP',
    'PUBLIC_HTTP_PORT',
    'PUBLIC_HTTPS_PORT',
    'PUBLIC_ORIGIN',
    'SSD_DB_DIR',
    'HDD_STORAGE_DIR',
    'TLS_CERT_DIR',
    'ACME_WEBROOT_DIR',
    'RELEASE_BACKEND_IMAGE',
    'RELEASE_FRONTEND_IMAGE',
    'INGRESS_SUBNET',
    'INGRESS_PROXY_IP',
    'BACKEND_PROXY_SUBNET',
    'FRONTEND_PROXY_IP',
    'UPDATE_CHANNEL',
    'UPDATE_RELEASE_PUBLIC_KEY',
    'UPDATE_INSTALL_BRIDGE_ENABLED',
    'UPDATE_ADMIN_USER_ID',
))


def verify_recovery_runtime(config, public_der):
    """Admit only the explicit user-installer runtime contract."""
    etc = CONFIG_PATH.parent

    require(
        config['runtime_env'] == str(etc / 'runtime.env'),
        'unexpected recovery runtime path',
    )

    root = Path(config['compose_project_dir'])

    require(
        root.is_absolute()
        and root.resolve(strict=True) == root,
        'noncanonical recovery deployment root',
    )

    path = Path(config['runtime_env'])

    raw = read_deployment_file(path, 0o600)

    require(
        path.lstat().st_gid == ROOT_GID
        and 0 < len(raw) <= 65536
        and raw.endswith(b'\n'),
        'unsafe recovery runtime environment',
    )

    values = {}

    for line in raw.decode('utf-8').splitlines():
        key, sep, value = line.partition('=')

        require(
            sep == '='
            and key in RECOVERY_RUNTIME_KEYS
            and key not in values
            and re.fullmatch(
                r'[A-Za-z0-9_./:@=+,-]+', value
            ) is not None,
            'invalid recovery runtime environment',
        )

        values[key] = value

    require(
        set(values) == RECOVERY_RUNTIME_KEYS,
        'incomplete recovery runtime environment',
    )

    require(
        values['UPDATE_CHANNEL'] == 'release',
        'Recovery requires RELEASE channel',
    )

    project = values['COMPOSE_PROJECT_NAME']

    require(
        re.fullmatch(r'[a-z][a-z0-9-]{1,30}', project)
        and project not in {
            'homecloud-preview', 'homecloud',
            'docker', 'test',
        },
        'invalid recovery project identity',
    )

    require(
        values['PUBLIC_HOST'] == config['public_host']
        and values['PUBLIC_HTTPS_PORT']
            == str(config['https_port']),
        'recovery endpoint identity mismatch',
    )

    require(
        values['UPDATE_INSTALL_BRIDGE_ENABLED'] == 'false',
        'unexpected base update bridge configuration',
    )

    require(
        values['UPDATE_RELEASE_PUBLIC_KEY']
        == base64.b64encode(public_der).decode('ascii'),
        'recovery release key mismatch',
    )

    owner = values['UPDATE_ADMIN_USER_ID']

    require(
        re.fullmatch(r'[1-9][0-9]{0,9}', owner)
        and int(owner) <= 2147483647,
        'invalid recovery update owner',
    )

    return project, hashlib.sha256(raw).hexdigest()


def recovery_mount_path(value):
    require(
        type(value) is str
        and value.startswith('/')
        and value != '/'
        and not any(
            char in value
            for char in ('\x00', '\r', '\n', '\\')
        ),
        'invalid recovery mount path',
    )

    normalized = os.path.normpath(value)

    require(
        normalized != '/'
        and not normalized.startswith('//'),
        'invalid normalized recovery mount path',
    )

    return normalized


def verify_recovery_mounts(
    config, deps, docker, role, container, service, runtime
):
    """Verify every declared bind against the existing container."""
    declared = service.get('volumes', [])

    require(
        type(declared) is list,
        'invalid recovery mount contract: ' + role,
    )

    expected = {}

    for mount in declared:
        require(
            type(mount) is dict
            and mount.get('type') == 'bind'
            and type(mount.get('read_only', False)) is bool,
            'unsupported recovery mount: ' + role,
        )

        target = recovery_mount_path(mount.get('target'))
        source = recovery_mount_path(mount.get('source'))

        require(
            target not in expected,
            'duplicate declared recovery mount: ' + role,
        )

        expected[target] = (
            source, not mount.get('read_only', False)
        )

    db_root = runtime.get('SSD_DB_DIR')
    storage_root = runtime.get('HDD_STORAGE_DIR')

    require(
        recovery_mount_path(db_root) == db_root
        and recovery_mount_path(storage_root) == storage_root,
        'noncanonical recovery data directory',
    )

    common = os.path.commonpath(
        (db_root, storage_root)
    )

    require(
        common not in (db_root, storage_root),
        'overlapping recovery data directories',
    )

    gate = str(
        Path(config['compose_project_dir'])
        / 'deploy/linux/startup-gate.sh'
    )

    critical = {}

    if role == 'db':
        critical = {
            '/var/lib/postgresql/data': (
                db_root, True
            ),
            '/run/homecloud/startup-gate.sh': (
                gate, False
            ),
            '/run/homecloud/startup.gate': (
                '/etc/homecloud/startup-db.gate', False
            ),
        }

    elif role == 'backend':
        critical = {
            '/storage': (
                storage_root, True
            ),
            '/run/homecloud/startup-gate.sh': (
                gate, False
            ),
            '/run/homecloud/startup.gate': (
                '/etc/homecloud/startup-backend.gate', False
            ),
            '/run/homecloud/maintenance': (
                '/etc/homecloud/maintenance', False
            ),
        }

    for target, binding in critical.items():
        require(
            expected.get(target) == binding,
            'critical recovery mount mismatch: '
            + role + ': ' + target,
        )

    inspected = json.loads(check_output(
        config, deps,
        docker + [
            'container', 'inspect', '--format',
            '{{json .Mounts}}', container,
        ],
    ))

    require(
        type(inspected) is list,
        'invalid actual recovery mounts: ' + role,
    )

    actual = {}

    for mount in inspected:
        require(
            type(mount) is dict
            and mount.get('Type') == 'bind'
            and type(mount.get('RW')) is bool,
            'unsupported actual recovery mount: ' + role,
        )

        target = recovery_mount_path(
            mount.get('Destination')
        )

        source = recovery_mount_path(
            mount.get('Source')
        )

        require(
            target not in actual,
            'duplicate actual recovery mount: ' + role,
        )

        actual[target] = (source, mount['RW'])

    require(
        actual == expected,
        'actual recovery mount mismatch: ' + role,
    )


def verify_recovery_services(config, deps, installed, project):
    """Bind recovery admission to the actual four-service deployment."""
    assert_runtime_identity(config, installed)

    roles = ('db', 'backend', 'frontend', 'ingress')
    runtime = read_runtime_values(config)

    rendered = json.loads(check_output(
        config, deps, compose_command(
            config, 'config', '--format', 'json'
        )
    ))

    require(
        type(rendered) is dict
        and rendered.get('name') == project,
        'recovery Compose project mismatch',
    )

    services = rendered.get('services')

    require(
        type(services) is dict
        and all(role in services for role in roles),
        'incomplete recovery service contract',
    )

    app_refs = dict(zip(
        ('backend', 'frontend'),
        lock_image_refs(installed),
    ))

    base = compose_command(config)
    docker = base[:base.index('compose')]

    expected_files = ','.join(
        str(Path(config['compose_project_dir']) / name)
        for name in RELEASE_COMPOSE_FILES
    )

    identities = set()

    for role in roles:
        service = services[role]

        require(
            type(service) is dict
            and service.get('platform') == 'linux/amd64',
            'unqualified recovery service platform: ' + role,
        )

        reference = service.get('image')

        require(
            type(reference) is str
            and re.fullmatch(
                r'[A-Za-z0-9./:_-]+@sha256:[a-f0-9]{64}',
                reference,
            ),
            'unpinned recovery image: ' + role,
        )

        if role in app_refs:
            require(
                reference == app_refs[role],
                'recovery application image mismatch: ' + role,
            )

        container = check_output(
            config, deps, compose_command(
                config, 'ps', '--all', '-q', role
            )
        )

        require(
            re.fullmatch(r'[a-f0-9]{64}', container)
            and container not in identities,
            'expected exactly one recovery container: ' + role,
        )

        identities.add(container)

        fields = check_output(
            config, deps,
            docker + [
                'container', 'inspect', '--format',
                '{{.Id}}\n'
                '{{json .Config.Labels}}\n'
                '{{.Config.Image}}\n'
                '{{.Image}}\n'
                '{{.State.Status}} '
                '{{.State.Health.Status}} '
                '{{.State.Restarting}} '
                '{{.State.Paused}}',
                container,
            ],
        ).splitlines()

        require(
            len(fields) == 5
            and fields[0] == container,
            'recovery container identity mismatch: ' + role,
        )

        labels = json.loads(fields[1])

        require(
            type(labels) is dict,
            'invalid recovery container labels: ' + role,
        )

        expected_labels = {
            'com.docker.compose.project': project,
            'com.docker.compose.service': role,
            'com.docker.compose.oneoff': 'False',
            'com.docker.compose.project.working_dir':
                config['compose_project_dir'],
            'com.docker.compose.project.config_files':
                expected_files,
        }

        for key, expected in expected_labels.items():
            require(
                labels.get(key) == expected,
                'recovery Compose label mismatch: '
                + role + ': ' + key,
            )

        config_hash = check_output(
            config, deps, compose_command(
                config, 'config', '--hash', role
            )
        ).split()

        require(
            len(config_hash) == 2
            and config_hash[0] == role
            and re.fullmatch(
                r'[a-f0-9]{64}', config_hash[1]
            )
            and labels.get('com.docker.compose.config-hash')
                == config_hash[1],
            'recovery Compose hash mismatch: ' + role,
        )

        require(
            fields[2] == reference,
            'recovery container image reference mismatch: ' + role,
        )

        require(
            re.fullmatch(
                r'sha256:[a-f0-9]{64}', fields[3]
            ),
            'invalid recovery container image ID: ' + role,
        )

        require(
            fields[4] == 'running healthy false false',
            'recovery container is not healthy: ' + role,
        )

        local = check_output(
            config, deps,
            docker + [
                'image', 'inspect', '--format',
                '{{.Id}} {{.Os}}/{{.Architecture}}',
                reference,
            ],
        )

        require(
            local == fields[3] + ' linux/amd64',
            'recovery local image identity mismatch: ' + role,
        )

        verify_recovery_mounts(
            config, deps, docker, role,
            container, service, runtime,
        )


def recovery_child_environment(
    config, identity, runtime_sha256, descriptors
):
    """Build a fresh environment without inherited secrets or overrides."""
    shared, local = descriptors

    require(
        type(shared) is int
        and type(local) is int
        and shared >= 3
        and local >= 3
        and shared != local,
        'invalid recovery operation descriptors',
    )

    require(
        HASH.fullmatch(runtime_sha256),
        'invalid recovery runtime fingerprint',
    )

    return {
        'PATH': '/usr/sbin:/usr/bin:/sbin:/bin',
        'HOME': '/root',
        'LC_ALL': 'C',
        'PYTHONDONTWRITEBYTECODE': '1',
        'HOMECLOUD_CONFIG_MODE': 'user-recovery-v1',
        'HOMECLOUD_RECOVERY_ROOT':
            config['compose_project_dir'],
        'HOMECLOUD_RECOVERY_RUNTIME_ENV':
            config['runtime_env'],
        'HOMECLOUD_RECOVERY_RUNTIME_SHA256':
            runtime_sha256,
        'HOMECLOUD_RECOVERY_PROJECT':
            identity['project'],
        'HOMECLOUD_RECOVERY_MANIFEST_SHA256':
            identity['manifest_sha256'],
        'HOMECLOUD_RECOVERY_OPERATION_FD':
            str(shared),
        'HOMECLOUD_RECOVERY_INSTALL_FD':
            str(local),
    }


@contextmanager
def recovery_handoff_descriptors(descriptors):
    """Duplicate caller-owned OFDs above reserved shell descriptors."""
    inherited = []

    try:
        for fd in descriptors:
            inherited.append(
                fcntl.fcntl(
                    fd, fcntl.F_DUPFD_CLOEXEC, 10
                )
            )

        require(
            len(inherited) == 2
            and len(set(inherited)) == 2
            and all(fd >= 10 for fd in inherited),
            'invalid recovery handoff descriptors',
        )

        yield tuple(inherited)

    finally:
        for fd in reversed(inherited):
            os.close(fd)


@contextmanager
def recovery_operation_window(deps):
    """Keep both operation locks for the entire admitted window."""
    require(os.geteuid() == 0, 'requires root')

    descriptors = acquire_operation_locks()

    try:
        assert_no_foreign_operation()

        require(
            not journal_exists(),
            'unfinished updater transaction prevents recovery',
        )

        etc = CONFIG_PATH.parent

        verify_deployment_parents(etc)
        verify_deployment_directory(etc)

        info = etc.lstat()

        require(
            info.st_uid == ROOT_UID
            and info.st_gid == ROOT_GID
            and stat.S_IMODE(info.st_mode) == 0o700,
            'unsafe recovery configuration directory',
        )

        config = load_config()

        require(
            PUBLIC_KEY_PATH == etc / 'release-public.b64',
            'unexpected recovery trust anchor path',
        )

        public_raw = read_deployment_file(
            PUBLIC_KEY_PATH, 0o644
        )

        require(
            PUBLIC_KEY_PATH.lstat().st_gid == ROOT_GID,
            'unsafe recovery trust anchor group',
        )

        public_der = base64.b64decode(
            public_raw.strip(), validate=True
        )

        project, runtime_sha256 = verify_recovery_runtime(
            config, public_der
        )

        deployment, _ = verify_local_deployment(
            config, deps, public_der
        )

        installed, _ = read_installed_lock()

        check_deployment_compatibility(
            deployment, installed
        )

        verify_recovery_services(
            config, deps, installed, project
        )

        verify_database_migrations(
            config, deps, installed
        )

        # Never return environment values or secrets.
        identity = {
            'channel': 'release',
            'project': project,
            'deployment_commit': deployment['commit'],
            'installed_commit': installed['commit'],
            'manifest_sha256': installed['manifest_sha256'],
        }

        current = read_deployment_file(
            Path(config['runtime_env']), 0o600
        )

        require(
            hashlib.sha256(current).hexdigest()
                == runtime_sha256,
            'recovery runtime changed during admission',
        )

        with recovery_handoff_descriptors(
            descriptors
        ) as inherited:
            child_environment = recovery_child_environment(
                config, identity, runtime_sha256, inherited
            )

            yield identity, inherited, child_environment

    finally:
        release_operation_locks(descriptors)


def run_backup_admission_probe(environment, descriptors):
    root = Path(environment['HOMECLOUD_RECOVERY_ROOT'])

    result = subprocess.run(
        [
            '/usr/bin/python3', '-B', '-E', '-s', '-S',
            str(root / 'scripts/backup-production.py'),
            'probe-user-backup',
        ],
        cwd=str(root),
        env=environment,
        pass_fds=tuple(descriptors),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=30,
        check=False,
    )

    require(
        result.returncode == 0,
        'backup coordinator admission refused',
    )

    try:
        response = json.loads(result.stdout)
    except (ValueError, UnicodeError):
        raise Refusal(
            'invalid backup coordinator admission response'
        ) from None

    require(
        response == {
            'format': 'homecloud-user-backup-probe-v1',
            'manifest_sha256':
                environment[
                    'HOMECLOUD_RECOVERY_MANIFEST_SHA256'
                ],
        },
        'backup coordinator identity mismatch',
    )

    return response


def recovery_backup_probe(deps):
    """Probe the coordinator inside the verified operation window."""
    with recovery_operation_window(deps) as admitted:
        _, descriptors, environment = admitted

        return run_backup_admission_probe(
            environment, descriptors
        )


def run_user_recovery(deps, mode, generation=None):
    require(
        os.geteuid() == 0 and sys.platform == 'linux',
        'Recovery requires root Linux host',
    )

    operations = {
        'recovery-backup': ['backup'],
        'recovery-validate': ['restore'],
        'recovery-restore': ['restore'],
    }

    require(mode in operations, 'invalid recovery operation')
    arguments = list(operations[mode])

    if mode == 'recovery-backup':
        require(generation is None, 'unexpected backup argument')
    else:
        require(
            type(generation) is str
            and re.fullmatch(
                r'hc_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{16}',
                generation,
            ),
            'invalid recovery generation',
        )
        arguments.append(generation)
        arguments.append(
            '--validate-only'
            if mode == 'recovery-validate'
            else '--yes'
        )

    with recovery_operation_window(deps) as admitted:
        identity, descriptors, environment = admitted
        root = Path(environment['HOMECLOUD_RECOVERY_ROOT'])

        result = subprocess.run(
            [
                '/usr/bin/python3', '-B', '-E', '-s', '-S',
                str(root / 'scripts/backup-production.py'),
                *arguments,
            ],
            cwd=str(root),
            env=environment,
            pass_fds=descriptors,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )

        require(
            result.returncode == 0,
            'Recovery coordinator failed; inspect maintenance state',
        )

        expected = {
            'recovery-backup': 'backup_production_completed',
            'recovery-validate': 'encrypted_offsite_validation_completed',
            'recovery-restore': 'encrypted_offsite_restore_completed',
        }[mode]

        events = []
        for line in result.stdout.splitlines():
            try:
                item = json.loads(line)
            except (ValueError, UnicodeError):
                continue

            if type(item) is dict and item.get('event') == expected:
                events.append(item)

        require(len(events) == 1, 'Recovery success receipt missing')

        observed = events[0].get('generation')

        require(
            type(observed) is str
            and re.fullmatch(
                r'hc_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{16}',
                observed,
            ),
            'invalid recovery success receipt',
        )

        if generation is not None:
            require(observed == generation, 'recovery generation mismatch')
        else:
            require(
                events[0].get('offsite_verified') is True,
                'offsite backup verification missing',
            )

        return {
            'event': expected,
            'generation': observed,
            'manifest_sha256': identity['manifest_sha256'],
        }


def recovery_admission(deps):
    """Read-only preflight; does not authorize a later operation."""
    with recovery_operation_window(deps) as admitted:
        identity, _, _ = admitted
        return identity



def main(argv=None, deps=None):
    deps = deps or Deps()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('install', 'archive', 'bootstrap', 'recovery-admission', 'recovery-backup', 'recovery-validate', 'recovery-restore'))
    parser.add_argument('generation', nargs='?')
    args = parser.parse_args(argv)

    if args.mode in (
        'recovery-backup',
        'recovery-validate',
        'recovery-restore',
    ):
        print(json.dumps(
            run_user_recovery(deps, args.mode, args.generation),
            sort_keys=True,
        ))
        return

    require(args.generation is None, 'unexpected worker argument')

    if args.mode == 'install':
        install(deps)
    elif args.mode == 'bootstrap':
        bootstrap(deps)
    elif args.mode == 'recovery-admission':
        result = recovery_admission(deps)
        print(json.dumps(result, sort_keys=True))
        print('RECOVERY_IDENTITY_PREFLIGHT_PASS')
    else:
        archive(deps)


if __name__ == '__main__':
    try:
        main()
    except RecoveryRequired:
        sys.exit('STOP: update needs manual operator review')
    except Exception:
        sys.exit('STOP: user update worker refused; see status receipt')
