"""Compatibility rules for verified releases and rendered Compose projects."""

import posixpath
import re


ROLES = ('db', 'backend', 'frontend', 'ingress')
APP_ROLES = ('backend', 'frontend')
SUPPORT_ROLES = {'db': 'postgres', 'ingress': 'ingress'}
SHA = re.compile(r'[a-f0-9]{64}')
IMAGE = re.compile(r'[a-zA-Z0-9./:_-]+@(sha256:[a-f0-9]{64})')
MIGRATION_DIR = 'backend/src/migrations/'
MIGRATION = re.compile(r'([1-9][0-9]{12})-([A-Za-z][A-Za-z0-9]*)[.]ts')
PG_VERSION = re.compile(r'(?:postgres \(PostgreSQL\) )?([1-9][0-9]*)[.]([0-9]+)')
REMOVABLE_ENV = ('UPDATE_GITHUB_TOKEN', 'UPDATE_GITHUB_USER')
SHARE_POLICY_KEYS = frozenset((
    'SHARE_MIME_POLICY', 'ALLOWED_SHARE_MIME_TYPES',
    'MAX_SHARE_SIZE', 'MAX_PUBLIC_ARCHIVE_BYTES',
))
SERVICE_SETTINGS = frozenset(('image', 'volumes', 'mem_limit', 'mem_reservation'))
HEALTH_TIMING = frozenset(('interval', 'timeout', 'retries', 'start_period', 'start_interval'))
LOG_ROTATION = frozenset(('max-size', 'max-file'))


class Incompatible(ValueError):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def require(condition, code):
    if not condition:
        raise Incompatible(code)


def migration_history(lock):
    """Derive TypeORM execution order from uniquely bound names and source hashes."""
    code = 'INVALID_MIGRATION_HISTORY'
    sources = lock.get('source_files')
    require(isinstance(sources, dict), code)
    history = []
    for path in sorted(name for name in sources if isinstance(name, str) and name.startswith(MIGRATION_DIR)):
        pattern = MIGRATION.fullmatch(path[len(MIGRATION_DIR):])
        checksum = sources[path]
        require(pattern is not None and isinstance(checksum, str) and SHA.fullmatch(checksum), code)
        stamp, name = pattern.groups()
        history.append((stamp, name + stamp, path, checksum))

    require(bool(history) and len({row[0] for row in history}) == len(history), code)
    require(lock.get('schema_migrations') == [row[1] for row in history], code)
    return history


def check_migrations(installed_lock, candidate_lock):
    installed = migration_history(installed_lock)
    candidate = migration_history(candidate_lock)
    require(candidate[:len(installed)] == installed, 'MIGRATION_HISTORY_CHANGED')
    return tuple(row[1] for row in candidate[len(installed):])


def check_applied_migrations(lock, rows):
    expected = [(stamp, name) for stamp, name, _, _ in migration_history(lock)]
    code = 'APPLIED_MIGRATION_HISTORY_MISMATCH'
    require(len(rows) == len(expected), code)
    for row, pair in zip(rows, expected):
        require(isinstance(row, (tuple, list)) and len(row) == 2
                and (str(row[0]), row[1]) == pair, code)


def relative_source(path, root):
    normalized = posixpath.normpath(path)
    if normalized.startswith(root + '/'):
        require(normalized == path, 'UNSIGNED_COMPOSE_ASSET')
        return normalized[len(root) + 1:]
    return None


def mount_contract(service, root, source_files):
    code = 'COMPOSE_MOUNT_CONTRACT_CHANGED'
    mounts = {}
    for mount in service.get('volumes', []):
        target, source = mount.get('target'), mount.get('source')
        require(mount.get('type') == 'bind' and isinstance(target, str)
                and target.startswith('/') and posixpath.normpath(target) == target
                and target not in mounts and isinstance(source, str)
                and source.startswith('/'), code)
        relative = relative_source(source, root)
        if target == '/run/homecloud/startup-gate.sh':
            require(relative == 'deploy/linux/startup-gate.sh', code)
        normalized = dict(mount)
        normalized.setdefault('read_only', False)
        if relative is not None:
            checksum = source_files.get(relative)
            require(isinstance(checksum, str) and SHA.fullmatch(checksum)
                    and normalized['read_only'] is True, 'UNSIGNED_COMPOSE_ASSET')
            normalized['source'] = None
        mounts[target] = normalized
    return mounts


def service_contract(service, root):
    contract = {key: value for key, value in service.items() if key not in SERVICE_SETTINGS}
    if 'build' in contract:
        build = dict(contract['build'])
        context = build.get('context')
        if isinstance(context, str):
            build['context'] = relative_source(context, root) or context
        contract['build'] = build
    if 'healthcheck' in contract:
        contract['healthcheck'] = {key: value for key, value in contract['healthcheck'].items()
                                   if key not in HEALTH_TIMING}
    if 'logging' in contract:
        logging = dict(contract['logging'])
        if logging.get('driver') == 'json-file':
            logging['options'] = {key: value for key, value in logging.get('options', {}).items()
                                  if key not in LOG_ROTATION}
        contract['logging'] = logging
    return contract


def pinned_refs(services):
    refs = {role: services[role].get('image') for role in ROLES}
    require(all(isinstance(ref, str) and IMAGE.fullmatch(ref) for ref in refs.values()),
            'UNQUALIFIED_RUNTIME_IMAGE')
    return refs


def check_qualified_refs(previous, candidate, lock):
    code = 'UNQUALIFIED_RUNTIME_IMAGE'
    images = lock.get('images', {})
    for role in APP_ROLES:
        image = images.get(role, {})
        require(candidate[role] == f"{image.get('repository')}@{image.get('digest')}", code)

    if lock.get('format') == 'homecloud-test-bundle-v1':
        runtime = lock['runtime']

        for role in ROLES:
            artifact = 'postgres' if role == 'db' else role

            require(
                candidate[role] == runtime[artifact]['reference'],
                code,
            )

        return

    runtime = lock.get('production_qualification', {}).get('runtime', {})
    for role, artifact in SUPPORT_ROLES.items():
        if previous[role] != candidate[role]:
            require(IMAGE.fullmatch(candidate[role]).group(1)
                    == runtime.get(artifact, {}).get('platform_digest'), code)


def check_compose(
    installed, candidate, *, installed_root, candidate_root,
    installed_lock, candidate_lock, share_policy_verified=False,
    share_policy_transition=None,
    bound_rollback_admission=False,
):
    """Admit the existing project and security contract with a new signed payload.

    The caller verifies the artifact signatures and source bytes, then uses
    --no-build. Absolute bind mounts and runtime security settings stay bound
    to the qualified installed project. Read-only signed program/config files
    retain their container targets when the deployment source moves.
    """
    previous_services, next_services = installed.get('services'), candidate.get('services')
    require(isinstance(installed.get('name'), str) and bool(installed['name'])
            and installed['name'] == candidate.get('name')
            and isinstance(previous_services, dict) and isinstance(next_services, dict)
            and set(previous_services) == set(next_services) == set(ROLES), 'COMPOSE_PROJECT_MISMATCH')

    def resources(project):
        return {key: value for key, value in project.items()
                if key not in ('name', 'services') and not key.startswith('x-')}

    require(resources(installed) == resources(candidate), 'COMPOSE_PROJECT_RESOURCES_CHANGED')
    previous_refs = pinned_refs(previous_services)
    refs = pinned_refs(next_services)
    check_qualified_refs(previous_refs, previous_refs, installed_lock)
    check_qualified_refs(previous_refs, refs, candidate_lock)

    for role in ROLES:
        before, after = previous_services[role], next_services[role]
        require(before.get('platform') == after.get('platform') == 'linux/amd64', 'UNQUALIFIED_RUNTIME_IMAGE')
        require(mount_contract(before, str(installed_root), installed_lock['source_files'])
                == mount_contract(after, str(candidate_root), candidate_lock['source_files']),
                'COMPOSE_MOUNT_CONTRACT_CHANGED')
        old_contract = service_contract(before, str(installed_root))
        new_contract = service_contract(after, str(candidate_root))
        old_environment = dict(old_contract.get('environment', {}))
        new_environment = dict(new_contract.get('environment', {}))
        if role == 'backend' and SHARE_POLICY_KEYS <= set(new_environment):
            # This signed candidate function also runs in older workers.
            # They lack the effective-runtime inspection and cutover scan.
            require(share_policy_verified, 'SHARE_POLICY_WORKER_REQUIRED')
            require(bound_rollback_admission is True,
                    'BOUND_ROLLBACK_WORKER_REQUIRED')
            old_policy = {}
            new_policy = {}

            for key in SHARE_POLICY_KEYS:
                before = old_environment.pop(key, None)
                after = new_environment.pop(key)

                if before is not None:
                    old_policy[key] = before
                if after is not None:
                    new_policy[key] = after

            if share_policy_transition is None:
                require(old_policy == new_policy,
                        'SHARE_POLICY_RUNTIME_CHANGED')
            else:
                require(
                    share_policy_transition == (old_policy, new_policy),
                    'SHARE_POLICY_RUNTIME_CHANGED',
                )
        for key in REMOVABLE_ENV:
            if key not in new_environment:
                old_environment.pop(key, None)
        old_contract['environment'] = old_environment
        new_contract['environment'] = new_environment
        require(old_contract == new_contract, 'COMPOSE_SERVICE_CONTRACT_CHANGED')
    return refs


def check_postgres_compatibility(data_major, installed_version, candidate_version):
    """Compare a PGDATA marker with observed qualified PostgreSQL binaries."""
    installed = PG_VERSION.fullmatch(installed_version.strip())
    candidate = PG_VERSION.fullmatch(candidate_version.strip())
    require(installed is not None and candidate is not None
            and installed[1] == candidate[1] == data_major.strip()
            and int(candidate[2]) >= int(installed[2]), 'POSTGRES_VERSION_INCOMPATIBLE')
