#!/usr/bin/env python3
"""Explicit recovery configuration; never executes env-file contents."""
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import stat
import sys

KEYS = set("DB_NAME DB_USER DB_PASSWORD REDIS_PASSWORD JWT_SECRET JWT_REFRESH_SECRET METRICS_TOKEN PUBLIC_HOST TLS_CERT_DIR ACME_WEBROOT_DIR MAX_FILE_SIZE MAX_TOTAL_SIZE CHUNK_SIZE MAX_CHUNK_SIZE COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES RELEASE_BACKEND_IMAGE RELEASE_FRONTEND_IMAGE PREVIOUS_BACKEND_IMAGE PREVIOUS_FRONTEND_IMAGE BACKUP_DIR STORAGE_PATH STORAGE_VOLUME BACKEND_IMAGE RETENTION_DAYS BACKUP_PRODUCTION_DIR BACKUP_OFFSITE_DIR BACKUP_OFFSITE_CONFIRMED BACKUP_WRITE_BARRIER_CONFIRMED BACKUP_AGE_RECIPIENTS_FILE BACKUP_AGE_IDENTITY_FILE BACKUP_RETAIN_COUNT BACKUP_RETENTION_DAYS".split())
KEYS.update("HTTP_PORT JWT_EXPIRES_IN JWT_REFRESH_EXPIRES_IN UPLOAD_SESSION_TTL_HOURS MAX_UPLOAD_CHUNKS SSD_DB_DIR HDD_STORAGE_DIR PUBLIC_HTTP_PORT PUBLIC_HTTPS_PORT PUBLIC_ORIGIN PUBLIC_BIND_IP BACKEND_PROXY_SUBNET FRONTEND_PROXY_IP INGRESS_SUBNET INGRESS_PROXY_IP".split())
SHARE_POLICY_KEYS = (
    'SHARE_MIME_POLICY', 'ALLOWED_SHARE_MIME_TYPES',
    'MAX_SHARE_SIZE', 'MAX_PUBLIC_ARCHIVE_BYTES',
)
KEYS.update(SHARE_POLICY_KEYS)
SHARE_POLICY_LABEL = 'io.homecloud.share-policy'
SHARE_ARCHIVE_DEFAULT_BYTES = '53687091200'
SHARE_MAX_SAFE_BYTES = '9007199254740991'
_MIME_COMPONENT = r'[a-z0-9][a-z0-9!#$&^_.+-]{0,126}'
_MIME = re.compile(_MIME_COMPONENT + '/' + _MIME_COMPONENT, re.ASCII | re.IGNORECASE)
REPO = Path(__file__).resolve().parent.parent

class ConfigError(ValueError):
    pass

def share_policy_values(values):
    return {key: values[key] for key in SHARE_POLICY_KEYS if key in values}


def validate_share_policy(values):
    """Validate the operator keys and return a canonical configuration."""
    legacy_key = 'ALLOWED_SHARE_MIME_TYPES'
    mode = values.get('SHARE_MIME_POLICY', 'allowlist' if legacy_key in values else 'all')
    if mode not in ('all', 'allowlist'):
        raise ConfigError('invalid SHARE_MIME_POLICY')

    result = {'SHARE_MIME_POLICY': mode}
    if legacy_key in values:
        legacy = values[legacy_key]
        if mode != 'allowlist' or not isinstance(legacy, str):
            raise ConfigError('invalid or conflicting ALLOWED_SHARE_MIME_TYPES')
        entries = [item.strip(' ') for item in legacy.split(',')]
        if any(not _MIME.fullmatch(item) for item in entries):
            raise ConfigError('invalid ALLOWED_SHARE_MIME_TYPES')
        result[legacy_key] = ','.join(sorted({item.lower() for item in entries}))
    elif mode == 'allowlist':
        raise ConfigError('missing ALLOWED_SHARE_MIME_TYPES')

    for key in ('MAX_SHARE_SIZE', 'MAX_PUBLIC_ARCHIVE_BYTES'):
        if key not in values:
            continue
        value = values[key]
        if not isinstance(value, str) or not re.fullmatch(r'[0-9]+', value):
            raise ConfigError('invalid ' + key)
        digits = value.lstrip('0')
        if not digits or len(digits) > len(SHARE_MAX_SAFE_BYTES) or (
            len(digits) == len(SHARE_MAX_SAFE_BYTES) and digits > SHARE_MAX_SAFE_BYTES
        ):
            raise ConfigError('invalid ' + key)
        result[key] = digits
    return result


LEGACY_SHARE_MIME_TYPES = (
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'application/pdf',
    'text/plain',
    'application/json',
    'application/zip',
)


def plan_legacy_share_policy(values, choice):
    """Plan a transition without modifying the installed runtime."""
    if type(values) is not dict or not set(values) <= {
        'ALLOWED_SHARE_MIME_TYPES', 'MAX_SHARE_SIZE',
    }:
        raise ConfigError('invalid legacy share policy')

    if choice not in ('preserve', 'all'):
        raise ConfigError('explicit share policy migration choice required')

    result = validate_share_policy(values)

    if 'ALLOWED_SHARE_MIME_TYPES' in values:
        original = {
            item.strip(' ')
            for item in values['ALLOWED_SHARE_MIME_TYPES'].split(',')
        }
        normalized = set(result['ALLOWED_SHARE_MIME_TYPES'].split(','))

        if original != normalized:
            raise ConfigError('legacy MIME normalization changes policy')

        if choice == 'all':
            raise ConfigError('explicit legacy MIME restrictions must be preserved')

        return result

    if choice == 'preserve':
        result['SHARE_MIME_POLICY'] = 'allowlist'
        result['ALLOWED_SHARE_MIME_TYPES'] = ','.join(
            sorted(LEGACY_SHARE_MIME_TYPES)
        )
    else:
        result['SHARE_MIME_POLICY'] = 'all'

    return validate_share_policy(result)


def validate_share_policy_snapshot(snapshot):
    """Accept only the four operator keys captured from a pinned container."""
    if (
        not isinstance(snapshot, dict) or set(snapshot) != {'version', 'configuration'}
        or type(snapshot['version']) is not int or snapshot['version'] not in (0, 1)
        or not isinstance(snapshot['configuration'], dict)
        or not set(snapshot['configuration']).issubset(SHARE_POLICY_KEYS)
    ):
        raise ConfigError('invalid backup share policy')
    values = snapshot['configuration']
    if snapshot['version'] == 0 and (
        'SHARE_MIME_POLICY' in values or 'MAX_PUBLIC_ARCHIVE_BYTES' in values
    ):
        raise ConfigError('backend image does not support configured share policy')
    validate_share_policy(values)
    return snapshot


def check_share_policy_restore(metadata, target):
    """Compare the backup policy to separately configured target authority."""
    validate_share_policy_snapshot(target)
    if not isinstance(metadata, dict):
        raise ConfigError('invalid backup metadata')
    version = metadata.get('format_version')
    if version == '1' and 'share_policy' not in metadata and target['version'] == 0:
        return
    if version != '2':
        raise ConfigError('backup has no verified compatible share policy')
    source = validate_share_policy_snapshot(metadata.get('share_policy'))
    if source['version'] != target['version']:
        raise ConfigError('backup share policy requires a compatible backend image')
    if source['version'] == 0:
        # Legacy values are case-sensitive. Preserve the observed configuration
        # rather than normalizing it to the semantics of the new application.
        if source['configuration'] != target['configuration']:
            raise ConfigError('target share policy differs from the backup')
        return
    expected = validate_share_policy(source['configuration'])
    current = validate_share_policy(target['configuration'])
    for policy in (expected, current):
        policy.setdefault('MAX_PUBLIC_ARCHIVE_BYTES', SHARE_ARCHIVE_DEFAULT_BYTES)
    if expected != current:
        raise ConfigError('target share policy differs from the backup')


def load_config():
    env = os.environ.copy()
    path = env.get('HOMECLOUD_ENV_FILE')
    mode = env.get('HOMECLOUD_CONFIG_MODE', 'file')
    require_legacy_recovery_intake(env)
    if mode == 'user-recovery-v1':
        if path:
            raise ConfigError('conflicting recovery configuration')
        if (('HOMECLOUD_RECOVERY_EXTERNAL_COMPOSE_SHA256' in env
                or 'HOMECLOUD_RECOVERY_EXTERNAL_AUTHORITY_SHA256' in env)
                and 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' not in env):
            raise ConfigError('external library recovery requires the SSD update checkpoint')

        try:
            if ('HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' in env
                    and 'HOMECLOUD_UPDATE_CHECKPOINT_DIR' not in env):
                raise ConfigError('SSD handoff requires an update checkpoint')
            if ('HOMECLOUD_UPDATE_CHECKPOINT_DIR' in env or
                    'HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT' in env):
                return load_user_update_checkpoint_config(env)
            values = load_user_backup_config(env)

            if 'BACKUP_DIR' in env:
                import recovery_storage as storage

                plain = Path(env['BACKUP_DIR'])
                local = Path(values['BACKUP_PRODUCTION_DIR'])

                if (
                    plain.name != 'plain'
                    or plain.parent.parent != local
                    or not plain.parent.name.startswith(
                        ('.plaintext_', '.restore_')
                    )
                    or plain.resolve(strict=True) != plain
                ):
                    raise ConfigError('invalid recovery staging directory')

                storage.qualified_state_path(plain)
                values['BACKUP_DIR'] = str(plain)

            return values

        except (OSError, ValueError, KeyError, TypeError):
            raise ConfigError(
                'user recovery configuration refused'
            ) from None

    if ('HOMECLOUD_UPDATE_CHECKPOINT_DIR' in env or 'HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT' in env or
            any(key.startswith('HOMECLOUD_RECOVERY_') for key in env)):
        raise ConfigError('inconsistent user recovery handoff')

    if mode not in ('file', 'environment'):
        raise ConfigError('invalid HOMECLOUD_CONFIG_MODE')
    if mode == 'environment':
        if path:
            raise ConfigError('HOMECLOUD_ENV_FILE conflicts with environment mode')
    else:
        if not path:
            raise ConfigError('HOMECLOUD_ENV_FILE required (or explicitly select environment mode)')
        p = Path(path)
        if not p.is_absolute():
            raise ConfigError('HOMECLOUD_ENV_FILE must be absolute')
        # /tmp may itself be a platform alias; reject the final file symlink.
        if p.is_symlink() or p.resolve().is_relative_to(REPO):
            raise ConfigError('HOMECLOUD_ENV_FILE must be external and not a symlink')
        try:
            fd = os.open(p, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | os.O_NONBLOCK)
            with os.fdopen(fd) as f:
                info = os.fstat(f.fileno())
                if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) not in (0o400, 0o440, 0o600, 0o640):
                    raise ConfigError('HOMECLOUD_ENV_FILE requires readable regular file mode 0400/0440/0600/0640')
                values = {}
                for number, line in enumerate(f, 1):
                    line = line.removesuffix('\n')
                    if not line.strip() or line.lstrip().startswith('#'):
                        continue
                    key, sep, value = line.partition('=')
                    key = key.strip()
                    if key not in SHARE_POLICY_KEYS:
                        value = value.strip()
                    if not sep or key not in KEYS or key in values:
                        raise ConfigError('invalid or duplicate config key at line %d' % number)
                    if value.startswith(('"', "'")):
                        if len(value) < 2 or value[-1] != value[0]:
                            raise ConfigError('invalid config quoting at line %d' % number)
                        value = value[1:-1]
                    if '\x00' in value or '\r' in value or '\n' in value:
                        raise ConfigError('invalid config value at line %d' % number)
                    values[key] = value
        except (OSError, UnicodeError):
            raise ConfigError('HOMECLOUD_ENV_FILE missing or unreadable') from None
        if any(values.get(key) != value for key, value in share_policy_values(env).items()):
            raise ConfigError('conflicting public share policy override')
        for key, value in values.items():
            env.setdefault(key, value)
    validate_share_policy(env)
    for key in ('DB_NAME', 'DB_USER', 'DB_PASSWORD', 'COMPOSE_FILE', 'COMPOSE_PROJECT_NAME'):
        if not env.get(key):
            raise ConfigError('missing required variable: ' + key)
    for key in ('DB_NAME', 'DB_USER'):
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,62}', env[key]):
            raise ConfigError('invalid SQL identifier: ' + key)
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', env['COMPOSE_PROJECT_NAME']):
        raise ConfigError('invalid COMPOSE_PROJECT_NAME')
    for name in env['COMPOSE_FILE'].split(':'):
        p = Path(name)
        if not p.is_absolute() or not p.is_file():
            raise ConfigError('COMPOSE_FILE requires existing absolute manifest paths')
    env['COMPOSE_PATH_SEPARATOR'] = ':'
    # Exported variables are the single resolved source. Prevent Compose dotenv loading.
    env['COMPOSE_ENV_FILES'] = '/dev/null'
    env['COMPOSE_DISABLE_ENV_FILE'] = '1'
    return env

USER_COMPOSE_FILES = (
    'docker-compose.yml',
    'docker-compose.production.yml',
    'docker-compose.production-updates.yml',
)

USER_RUNTIME_ENV = '/etc/homecloud/runtime.env'
USER_DOCKER_CONFIG = '/etc/homecloud/docker'
USER_DOCKER_SOCKET = 'unix:///var/run/docker.sock'


MANUAL_SSD_INTENT = 'HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT'
MANUAL_SSD_FORMAT = 'homecloud-manual-ssd-recovery-v1'
_MANUAL_ACTIONS = frozenset(('admission', 'backup', 'validate', 'restore'))
_MANUAL_CHECKPOINT_KEYS = frozenset((
    'HOMECLOUD_UPDATE_CHECKPOINT_DIR',
    'HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT',
    'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT',
    'HOMECLOUD_RECOVERY_EXTERNAL_COMPOSE_SHA256',
    'HOMECLOUD_RECOVERY_EXTERNAL_AUTHORITY_SHA256',
    'HOMECLOUD_ENV_FILE',
))
_MANUAL_HASH = re.compile(r'[a-f0-9]{64}')
_MANUAL_GENERATION = re.compile(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}')


def read_manual_ssd_recovery_intent(environment, *, action=None, generation=None):
    """Read an action-bound worker handoff, not permission to stop or write.

    After this admission the caller still must bind channel/runtime/manifest
    against the signed installed deployment, the current physical SSD and
    external authority, and the operation-specific maintenance fence.
    """
    if MANUAL_SSD_INTENT not in environment:
        if action is not None or generation is not None:
            raise ConfigError('manual SSD recovery intent required')
        return None

    raw = environment[MANUAL_SSD_INTENT]
    if (environment.get('HOMECLOUD_CONFIG_MODE') != 'user-recovery-v1'
            or any(key in environment for key in _MANUAL_CHECKPOINT_KEYS)
            or type(raw) is not str or not (0 < len(raw) <= 4096) or not raw.isascii()):
        raise ConfigError('invalid manual SSD recovery authority')

    def object_pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ConfigError('duplicate manual SSD intent field')
            result[key] = value
        return result

    try:
        intent = json.loads(raw, object_pairs_hook=object_pairs)
    except (ValueError, RecursionError):
        raise ConfigError('invalid manual SSD recovery intent') from None

    def digest(value):
        return type(value) is str and _MANUAL_HASH.fullmatch(value) is not None

    if (type(intent) is not dict or set(intent) != {
            'format', 'action', 'generation', 'channel', 'project',
            'runtime_sha256', 'manifest_sha256', 'upload_contract', 'external',
            } or intent['format'] != MANUAL_SSD_FORMAT
            or type(intent['action']) is not str or intent['action'] not in _MANUAL_ACTIONS
            or intent['channel'] not in ('release', 'test')
            or type(intent['project']) is not str
            or re.fullmatch(r'[a-z][a-z0-9-]{1,30}', intent['project']) is None
            or intent['project'] in ('homecloud-preview', 'homecloud', 'docker', 'test')
            or not digest(intent['runtime_sha256']) or not digest(intent['manifest_sha256'])
            or raw != json.dumps(intent, sort_keys=True, separators=(',', ':'), ensure_ascii=True)):
        raise ConfigError('invalid manual SSD recovery intent')

    requested_generation = intent['generation']
    if intent['action'] in ('admission', 'backup'):
        valid_generation = requested_generation is None
    else:
        valid_generation = (type(requested_generation) is str
                            and _MANUAL_GENERATION.fullmatch(requested_generation) is not None)
    if (not valid_generation or (action is None and generation is not None)
            or (action is not None and (intent['action'], requested_generation) != (action, generation))):
        raise ConfigError('manual SSD recovery action or generation differs')

    if ((intent['project'], intent['runtime_sha256'], intent['manifest_sha256']) != (
            environment.get('HOMECLOUD_RECOVERY_PROJECT'),
            environment.get('HOMECLOUD_RECOVERY_RUNTIME_SHA256'),
            environment.get('HOMECLOUD_RECOVERY_MANIFEST_SHA256'))):
        raise ConfigError('manual SSD recovery identity differs')

    upload = intent['upload_contract']
    if (type(upload) is not dict or set(upload) != {
            'mode', 'inventory_sha256', 'override', 'override_sha256', 'gate_sha256',
            } or upload['mode'] != 'on'
            or upload['override'] != str(Path(USER_RUNTIME_ENV).parent / 'upload-ssd.compose.json')
            or not all(digest(upload[key]) for key in ('inventory_sha256', 'override_sha256', 'gate_sha256'))):
        raise ConfigError('manual recovery requires the exact SSD ON contract')

    external = intent['external']
    if (external is not None and (type(external) is not dict or set(external) != {
            'overlay_sha256', 'authority_sha256',
            } or not all(digest(value) for value in external.values()))):
        raise ConfigError('invalid manual external recovery authority')

    import recovery_storage as storage
    try:
        storage.verify_user_recovery_locks(environment)
    except (OSError, ValueError, TypeError):
        raise ConfigError('manual SSD recovery lock authority refused') from None

    return intent


def require_legacy_recovery_intake(environment):
    if MANUAL_SSD_INTENT in environment or ORDINARY_VALIDATION_STAGE_FD in environment:
        raise ConfigError('manual SSD recovery requires the ordinary coordinator')


def verified_user_recovery_root(environment=None):
    """Select user authority only after verifying the handoff."""
    if environment is None:
        environment = os.environ

    mode = environment.get(
        'HOMECLOUD_CONFIG_MODE', 'file'
    )

    if mode != 'user-recovery-v1':
        if ('HOMECLOUD_UPDATE_CHECKPOINT_DIR' in environment or
                'HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT' in environment or
                any(key.startswith('HOMECLOUD_RECOVERY_') for key in environment)):
            raise ConfigError(
                'inconsistent user recovery handoff'
            )

        return None

    import recovery_storage as storage

    try:
        storage.verify_user_recovery_identity(
            environment
        )
    except (OSError, ValueError, KeyError, TypeError):
        raise ConfigError(
            'user recovery Docker authority refused'
        ) from None

    return storage.user_recovery_runtime_root(environment)



_ORDINARY_COMMANDS = ContextVar('homecloud_ordinary_commands', default=None)
_ORDINARY_REFERENCE_SCOPE = ContextVar('ordinary_reference_scope',default=())


@contextmanager
def ordinary_recovery_commands(environment, expected, *, action, generation):
    """Expose the signed Compose plan only to the same checked writer process.

    No subprocess inherits this context, and the legacy loader still refuses
    a manual intent. This is command selection for the trusted coordinator, not
    a maintenance lock or permission to write.
    """
    import recovery_storage as storage

    if (_ORDINARY_COMMANDS.get() is not None or action not in ('backup','restore')
            or environment.get(MANUAL_SSD_INTENT) != os.environ.get(MANUAL_SSD_INTENT)
            or load_ordinary_ssd_recovery_config(environment,action=action,generation=generation) != expected):
        raise ConfigError('ordinary recovery command authority refused')
    descriptors = storage.verify_user_recovery_locks(environment)
    scope = (dict(environment),descriptors,tuple(expected['compose_argv']))
    wrappers = tuple(Path(storage.clean_path(path)) for path in expected.get('plan',{}).get('manual_nfs_wrapper_paths',()))
    token = _ORDINARY_COMMANDS.set(scope)
    reference_token = _ORDINARY_REFERENCE_SCOPE.set(wrappers)
    try:
        yield
    finally:
        _ORDINARY_REFERENCE_SCOPE.reset(reference_token)
        _ORDINARY_COMMANDS.reset(token)


def checked_ordinary_command_scope():
    scope = _ORDINARY_COMMANDS.get()
    if scope is None:
        return None
    import recovery_storage as storage

    environment, descriptors, argv = scope
    if (environment.get(MANUAL_SSD_INTENT) != os.environ.get(MANUAL_SSD_INTENT)
            or storage.verify_user_recovery_locks(environment) != descriptors):
        raise ConfigError('ordinary recovery command scope changed')
    return argv


def checked_ordinary_reference_scope():
    wrappers = _ORDINARY_REFERENCE_SCOPE.get()
    if wrappers and checked_ordinary_command_scope() is None:
        raise ConfigError('ordinary NFS reference scope changed')
    return wrappers


def docker_command(*args):
    if checked_ordinary_command_scope() is not None:
        return user_docker_command(*args)
    require_legacy_recovery_intake(os.environ)
    root = verified_user_recovery_root()

    if root is not None:
        return user_docker_command(*args)

    return ['docker', *args]


def qualified_recovery_site_edge(environment, *, worker=None, manifest=None, root=None):
    """Use the already signed worker's exact active overlay; no ambient path.

    This is also the close-gate authority for all existing signed recovery
    intake paths. Legacy installations have no active receipt or extra args.
    """
    import recovery_storage as storage
    config_dir=storage.RELEASE_MAINTENANCE_ROOT.parent
    active=config_dir/'site-edge'/'active.json'
    if not os.path.lexists(active): return None
    try:
        runtime,verified=storage.verify_user_recovery_identity(environment,include_manifest=True)
        verified_root=storage.user_recovery_runtime_root(environment)
        descriptors=storage.verify_user_recovery_locks(environment)
        if manifest is not None and manifest!=verified or root is not None and root!=verified_root:
            raise ConfigError('site edge recovery signed authority changed')
        if worker is None:
            relative='deploy/user/update-worker.py'
            raw=signed_recovery_source(storage,verified_root,verified,relative)
            worker={'__name__':'homecloud_signed_site_edge_recovery','__file__':str(verified_root/relative)}
            exec(compile(raw,str(verified_root/relative),'exec'),worker)
        required=('qualified_active_site_edge','close_active_site_edge','load_config','Deps')
        if (worker.get('CONFIG_PATH')!=config_dir/'update-worker.json'
                or not all(callable(worker.get(name)) for name in required)
                or not isinstance(worker.get('Refusal'),type) or not issubclass(worker['Refusal'],Exception)):
            raise ConfigError('signed recovery lacks active site edge capability')
        try:
            config=worker['load_config']()
            if config.get('compose_project_dir')!=str(verified_root) or config.get('runtime_env')!=USER_RUNTIME_ENV:
                raise ConfigError('site edge recovery worker root differs')
            edge=worker['qualified_active_site_edge'](config,verified_lock=verified)
        except worker['Refusal']:
            raise ConfigError('site edge recovery authority refused') from None
        if (type(edge) is not dict or not isinstance(edge.get('path'),str)
                or Path(edge['path']).parent.parent!=config_dir/'site-edge'/'profiles'
                or Path(edge['path']).name!='inner-overlay.yml'
                or storage.verify_user_recovery_locks(environment)!=descriptors
                or storage.verify_user_recovery_identity(environment,include_manifest=True)!=(runtime,verified)):
            raise ConfigError('site edge recovery authority differs')
        return worker,config,descriptors,edge
    except (OSError,ValueError,TypeError,KeyError,SyntaxError) as error:
        if isinstance(error,ConfigError):raise
        raise ConfigError('site edge recovery refused') from None


def close_signed_active_site_edge_for_recovery(environment):
    qualified=qualified_recovery_site_edge(environment)
    if qualified is None:return False
    worker,config,descriptors,_=qualified
    try:
        if worker['close_active_site_edge'](config,worker['Deps'](),lock_fds=descriptors) is not True:
            raise ConfigError('active site edge closure was not verified')
    except worker['Refusal']:
        raise ConfigError('active site edge closure refused') from None
    return True


def compose_command():
    ordinary = checked_ordinary_command_scope()
    if ordinary is not None:
        return list(ordinary)
    require_legacy_recovery_intake(os.environ)
    root = verified_user_recovery_root()

    if root is not None:
        if 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' in os.environ:
            return qualify_user_upload_recovery_config(
                os.environ)['compose_argv']
        command=user_compose_command(root)
        edge=qualified_recovery_site_edge(os.environ,root=root)
        if edge is not None:command+=['-f',edge[3]['path']]
        return command

    if qualified_recovery_site_edge(os.environ) is not None:
        raise ConfigError('active site edge requires signed recovery authority')
    return ['docker', 'compose', '--env-file', '/dev/null']


def user_docker_command(*args):
    """Construct fixed local Docker authority.

    This function builds argv only. It does not authorize recovery.
    """
    return [
        '/usr/bin/env', '-i',
        'HOME=/root',
        'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
        'docker',
        '--config', USER_DOCKER_CONFIG,
        '--host', USER_DOCKER_SOCKET,
        *args,
    ]


def user_compose_command(project_root):
    """Build Compose argv from an already verified deployment root."""
    root = Path(project_root)

    if (
        not root.is_absolute()
        or root == Path('/')
        or '..' in root.parts
        or root.resolve(strict=True) != root
        or not root.is_dir()
    ):
        raise ConfigError(
            'noncanonical user recovery deployment root'
        )

    command = user_docker_command(
        'compose',
        '--project-directory', str(root),
        '--env-file', USER_RUNTIME_ENV,
    )

    for name in USER_COMPOSE_FILES:
        path = root / name

        if (
            not path.is_file()
            or path.is_symlink()
            or path.resolve(strict=True) != path
        ):
            raise ConfigError(
                'invalid user recovery Compose manifest'
            )

        command.extend(('-f', str(path)))

    return command

def signed_recovery_source(storage, root, manifest, relative):
    """Use the manifest bound to the verified worker handoff, not ambient code."""
    sources = manifest.get('source_files')
    digest = sources.get(relative) if type(sources) is dict else None
    if not isinstance(digest, str) or not re.fullmatch(r'[a-f0-9]{64}', digest):
        raise ConfigError('missing signed recovery source')
    path = root / relative
    raw = storage.read_user_recovery_file(
        path, 0o644, storage.BACKUP_STATE_GID, 2 * 1024 * 1024,
    )
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ConfigError('signed recovery source changed')
    return raw



def load_signed_recovery_preflight(storage, root, manifest):
    relative = 'deploy/linux/preflight.py'
    raw = signed_recovery_source(storage, root, manifest, relative)
    preflight = {'__name__': 'homecloud_signed_recovery_preflight',
                 '__file__': str(root / relative)}
    exec(compile(raw, str(root / relative), 'exec'), preflight)
    if (not callable(preflight.get('check_prepared_upload'))
            or not isinstance(preflight.get('Refusal'), type)
            or not issubclass(preflight['Refusal'], Exception)):
        raise ConfigError('signed preflight lacks physical SSD qualification')
    preflight['command'] = storage.upload_host_probe
    return preflight


# Separate v3 reference planning and recovery admission. A metadata plan is
# not authority to touch an archive or its data. Actual recovery requires both
# signed host locks, the exact root-owned retired generation, and the signed DB
# pending-state guard under the existing writer inhibitor. Legacy paths still
# refuse v3 rather than treating remote wrappers as local source bytes.
_APPEND_ENV='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES'
_APPEND_WRITER_ENV='HOMECLOUD_NFS_APPEND_WRITER_SOURCES'
_APPEND_UPLOAD_ENABLE='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_UPLOAD_ENABLED'
NFS_CAPTURE_REFERENCE_RECOVERY_PROTOCOL='nfs-capture-reference-only-v1'
_APPEND_CAPTURE_READER_ENV='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES'
_APPEND_CAPTURE_WRITER_ENV='HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES'
ORDINARY_APPEND_GENERATION='HOMECLOUD_ORDINARY_APPEND_GENERATION'
_APPEND_PROFILE_FIELDS=("version","kind","key","server","exportPath","filesystemRoot",
    "minor","security","rootHandleSha256","markerHandleSha256","markerSha256",
    "stagingHandleSha256","uploadDirectory","uploadHandleSha256")


def _ordinary_reject_unwired_append(external):
    if external is not None and ('append_writer' in external or any(k in external['backend']['environment'] for k in (_APPEND_ENV,_APPEND_UPLOAD_ENABLE,_APPEND_CAPTURE_READER_ENV,_APPEND_CAPTURE_WRITER_ENV))):
        raise ConfigError('ordinary recovery requires signed drained NFS append reference-only coordinator')


def _ordinary_append_identity(profile):
    import ipaddress
    if (type(profile) is not dict or set(profile)!=set(_APPEND_PROFILE_FIELDS)
            or type(profile['version']) is not int or profile['version']!=3
            or profile['kind']!='nfs4-appendonly' or type(profile['minor']) is not int or profile['minor']!=2
            or profile['security']!='sys' or type(profile['key']) is not str
            or not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}',profile['key'])
            or type(profile['server']) is not str or str(ipaddress.IPv4Address(profile['server']))!=profile['server']
            or int(profile['server'].split('.')[0]) in (0,127) or int(profile['server'].split('.')[0])>=224):
        raise ValueError()
    for field in ('exportPath','filesystemRoot'):
        value=profile[field]
        if (type(value) is not str or len(value)>255 or not re.fullmatch(r'/(?:[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*)?',value)
                or any(part in ('.','..') for part in value.split('/'))):
            raise ValueError()
    handles=('rootHandleSha256','markerHandleSha256','stagingHandleSha256','uploadHandleSha256')
    if (any(type(profile[field]) is not str or not re.fullmatch(r'[a-f0-9]{64}',profile[field]) for field in handles+('markerSha256',))
            or len({profile[field] for field in handles})!=4):
        raise ValueError()
    name=profile['uploadDirectory']
    if (type(name) is not str or not name or len(name.encode('utf-8'))>255 or '/' in name or chr(92) in name
            or name in ('.','..','.homecloud-nfs-source','.homecloud-nfs-staging')
            or any(ord(char)<32 or ord(char)==127 for char in name)):
        raise ValueError()
    stable=['nfs-append-v1']+[profile[field] for field in _APPEND_PROFILE_FIELDS]+['.homecloud-nfs-staging',1001,65533]
    return 'nfs-append-v1:'+hashlib.sha256(json.dumps(stable,separators=(',',':'),ensure_ascii=False).encode('utf-8')).hexdigest()


def ordinary_ssd_append_reference_inventory(external):
    """Metadata-only plan; not authorization to capture or replay application data."""
    if external is None:return None
    try:
        backend=external['backend'];env=backend['environment']
        if _APPEND_ENV not in env:
            if 'append_writer' in external or any(k in env for k in (_APPEND_UPLOAD_ENABLE,_APPEND_CAPTURE_READER_ENV,_APPEND_CAPTURE_WRITER_ENV)):raise ValueError()
            return None
        if env.get(_APPEND_UPLOAD_ENABLE) != '1':raise ValueError()
        raw=env[_APPEND_ENV]
        if type(raw) is not str or not 0<len(raw)<=16384:raise ValueError()
        profiles=json.loads(raw)
        if (type(profiles) is not list or len(profiles)!=1
                or json.dumps(profiles,sort_keys=True,separators=(',',':'),ensure_ascii=True)!=raw):raise ValueError()
        profile=profiles[0];identity=_ordinary_append_identity(profile);key=profile['key']
        authority=external['authority_sha256']
        if type(authority) is not str or not re.fullmatch(r'[a-f0-9]{64}',authority):raise ValueError()
        rw='/mnt/homecloud-external-rw/'+key;ro='/mnt/homecloud-external-append-read/'+key;ipc='/run/homecloud-nfs-append/transport'
        target='/run/homecloud-nfs-append'
        def bind(source,target,readonly):
            return {'type':'bind','source':source,'target':target,'read_only':readonly,'bind':{'create_host_path':False}}
        expected_writer={'image':'${RELEASE_BACKEND_IMAGE}','entrypoint':['/usr/local/bin/node','/app/dist/external-libraries/nfs-append/nfs-append-writer-entry.js'],
            'command':[],'user':'1001:65533','network_mode':'none','read_only':True,'cap_drop':['ALL'],'security_opt':['no-new-privileges:true'],
            'restart':'unless-stopped','platform':'linux/amd64','init':True,'cpus':1.0,'mem_limit':'256m','memswap_limit':'256m','pids_limit':32,
            'healthcheck':{'test':['CMD','/usr/local/bin/node','/app/dist/external-libraries/nfs-append/nfs-append-writer-health.js'],'interval':'5s','timeout':'3s','retries':5},
            'environment':{_APPEND_WRITER_ENV:raw},
            'volumes':[bind(rw,'/external-libraries-rw/'+key,False),bind(ipc,target,False)]}
        # The capture capability is part of the already signed combined
        # authority. Accept ONLY the exact canonical paired projection of the
        # existing append source. Never let an unpaired/changed descriptor or
        # another environment variable broaden the reference-only fence.
        if _APPEND_CAPTURE_WRITER_ENV in env:raise ValueError()
        writer_env=external['append_writer']['environment']
        if type(writer_env) is not dict:raise ValueError()
        has_capture=_APPEND_CAPTURE_READER_ENV in env
        if has_capture != (_APPEND_CAPTURE_WRITER_ENV in writer_env):raise ValueError()
        if has_capture:
            descriptor={'protocol':'append-resumable-v1','sourceIdentity':identity,
                        **{field:profile[field] for field in ('rootHandleSha256','markerHandleSha256',
                           'stagingHandleSha256','uploadHandleSha256','markerSha256')}}
            capture=json.dumps([descriptor],sort_keys=True,separators=(',',':'),ensure_ascii=True)
            if env[_APPEND_CAPTURE_READER_ENV]!=capture or writer_env[_APPEND_CAPTURE_WRITER_ENV]!=capture:raise ValueError()
            expected_writer['environment'][_APPEND_CAPTURE_WRITER_ENV]=capture
        if external['append_writer']!=expected_writer:raise ValueError()
        expected_reader=[bind(ro,'/external-libraries-append/'+key,True),bind(ipc,target,True)]
        mounts=backend['volumes']
        if type(mounts) is not list or any(mounts.count(item)!=1 for item in expected_reader):raise ValueError()
        old=[]
        def overlaps(a,b):return a==b or a.startswith(b.rstrip('/')+'/') or b.startswith(a.rstrip('/')+'/')
        for m in mounts:
            if m in expected_reader:continue
            if (type(m) is not dict or m.get('type')!='bind' or type(m.get('source')) is not str or type(m.get('target')) is not str
                    or any(overlaps(m['source'],path) for path in (rw,ro,ipc))
                    or any(overlaps(m['target'],path) for path in ('/external-libraries-rw','/external-libraries-append',target))):raise ValueError()
            old.append(m)
        legacy={'authority_sha256':authority,'backend':{'environment':{k:v for k,v in env.items() if k not in (_APPEND_ENV,_APPEND_UPLOAD_ENABLE,_APPEND_CAPTURE_READER_ENV)},'volumes':old}}
        nfs=ordinary_ssd_nfs_references(legacy)
        local=json.loads(env['HOMECLOUD_EXTERNAL_LIBRARY_SOURCES'])
        if type(local) is not list:raise ValueError()
        entries=ordinary_ssd_external_entries(legacy) if local or nfs is not None else []
        previous=nfs['nfs_sources'] if nfs is not None else []
        if key in {row['key'] for row in entries}|{row['source_key'] for row in previous} or len(entries)+len(previous)+1>16:raise ValueError()
        return {'reference':{'nfs_authority_sha256':authority,'nfs_sources':previous,
                            'nfs_append_sources':[{'source_key':key,'source_identity':identity,'contents':'reference-only'}]},
                'nas_wrapper_paths':sorted([ro,rw]),'ipc_path':ipc,'legacy':legacy}
    except (ValueError,TypeError,KeyError,RecursionError,UnicodeError):
        raise ConfigError('NFS append reference-only writer fence or paired projection unavailable') from None

def ordinary_ssd_append_reference_plan(external,write_fence):
    """Only a trusted closed generation and zero unresolved operations admit capture."""
    inventory=ordinary_ssd_append_reference_inventory(external)
    if inventory is None:return None
    reference=inventory['reference'];f=write_fence
    if (type(f) is not dict or set(f)!={'format','authority_sha256','source_identity','writer_generation',
            'admission_closed','generation_retired','all_children_reaped','unresolved_operations'}
            or f['format']!='homecloud-nfs-append-drain-v1' or f['authority_sha256']!=reference['nfs_authority_sha256']
            or f['source_identity']!=reference['nfs_append_sources'][0]['source_identity']
            or type(f['writer_generation']) is not str or not re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}',f['writer_generation'])
            or any(f[k] is not True for k in ('admission_closed','generation_retired','all_children_reaped'))
            or type(f['unresolved_operations']) is not int or f['unresolved_operations']!=0):
        raise ConfigError('NFS append reference-only writer fence unavailable')
    return {k:v for k,v in inventory.items() if k!='legacy'}


def ordinary_append_retirement_evidence(active,retired,current,reference):
    """Compare only exact, already validated receipts (never archive fields)."""
    if (type(active) is not dict or active.get('phase')!='active' or current is not None
            or retired!=dict(active,phase='retired')
            or active.get('authoritySha256')!=reference['nfs_authority_sha256']
            or active.get('sourceIdentity')!=reference['nfs_append_sources'][0]['source_identity']):
        raise ConfigError('Exact NFS append generation has not permanently retired')
    return {'writer_generation':active['generationId'],'authority_sha256':active['authoritySha256'],
            'source_identity':active['sourceIdentity']}


def _verify_append_retired(environment,reference,confirm_scope):
    """Use only the original signed worker and durable root ledger under both locks."""
    import recovery_storage as storage
    locks=storage.verify_user_recovery_locks(environment)
    _runtime,manifest=storage.verify_user_recovery_identity(environment,include_manifest=True)
    root=storage.user_recovery_runtime_root(environment)
    relative='deploy/user/update-worker.py'
    raw=signed_recovery_source(storage,root,manifest,relative)
    worker={'__name__':'homecloud_signed_append_retirement','__file__':str(root/relative)}
    exec(compile(raw,str(root/relative),'exec'),worker)
    if (not isinstance(worker.get('Refusal'),type) or not issubclass(worker['Refusal'],Exception)
            or not all(callable(worker.get(k)) for k in ('append_ledger_read','append_ledger_directory','validate_append_generation_receipt','unique_upload_json','_nfs_profile_present'))):
        raise ConfigError('Signed NFS append retirement authority unavailable')
    try:
        handoff=environment[ORDINARY_APPEND_GENERATION]
        if type(handoff) is not str or not 1<=len(handoff)<=4096 or not handoff.isascii():raise ValueError()
        active=worker['validate_append_generation_receipt'](json.loads(handoff,object_pairs_hook=worker['unique_upload_json']))
        if (handoff!=json.dumps(active,sort_keys=True,separators=(',',':'),ensure_ascii=True)
                or handoff!=os.environ.get(ORDINARY_APPEND_GENERATION)):raise ValueError()
        directory=worker['append_ledger_directory']()
        if worker['_nfs_profile_present'](directory/'retirement.pending.json'):raise ValueError()
        read=worker['append_ledger_read']
        retired=read(directory,'retired-'+active['generationId']+'.json')
        evidence=ordinary_append_retirement_evidence(active,retired,read(directory,'active.json'),reference)
        if (read(directory,'retired-'+active['generationId']+'.json')!=retired or read(directory,'active.json') is not None
                or worker['_nfs_profile_present'](directory/'retirement.pending.json')):
            raise ValueError()
        if storage.verify_user_recovery_locks(environment)!=locks or not confirm_scope():raise ValueError()
        return evidence
    except (OSError,ValueError,TypeError,KeyError,AttributeError,worker['Refusal']):
        raise ConfigError('Exact NFS append retirement evidence unavailable') from None


def verify_ordinary_append_retired(environment,approved):
    reference=approved['plan'].get('manual_nfs_reference',{})
    if 'nfs_append_sources' not in reference:
        if ORDINARY_APPEND_GENERATION in environment:raise ConfigError('Unexpected NFS append recovery generation')
        return None
    intent=read_manual_ssd_recovery_intent(environment)
    if intent!=approved['intent'] or intent['action'] not in ('backup','restore'):
        raise ConfigError('NFS append retirement proof requires owned writer operation')
    return _verify_append_retired(environment,reference,lambda:read_manual_ssd_recovery_intent(environment)==intent)


def verify_checkpoint_append_retired(environment,plan):
    reference=plan.get('checkpoint_nfs_reference')
    if reference is None:
        if ORDINARY_APPEND_GENERATION in environment:raise ConfigError('Unexpected NFS append checkpoint generation')
        return None
    if (read_manual_ssd_recovery_intent(environment) is not None
            or 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' not in environment
            or reference['nfs_authority_sha256'] != environment.get('HOMECLOUD_RECOVERY_EXTERNAL_AUTHORITY_SHA256')):
        raise ConfigError('NFS append retirement proof requires signed update checkpoint')
    return _verify_append_retired(environment,reference,lambda:qualify_user_upload_recovery_config(
        environment,verify_physical='upload_physical' in plan)==plan)


def ordinary_ssd_external_paths(external):
    _ordinary_reject_unwired_append(external)
    roots = set()
    if external is not None:
        volumes = external['backend']['volumes']
        if (type(volumes) is not list or not volumes or any(
                type(bind) is not dict or bind.get('type') != 'bind'
                or bind.get('bind') != {'create_host_path': False}
                or type(bind.get('source')) is not str for bind in volumes)):
            raise ConfigError('ordinary recovery requires qualified external mount sources')
        roots.update(bind['source'] for bind in volumes)
    return sorted(roots)

def ordinary_ssd_nfs_references(external):
    """Derive reference-only evidence from the signed qualified projection.

    No remote path, mount state or bytes are consulted; the worker's combined
    authority binds the exact raw NFS profile and canonical Compose overlay.
    """
    _ordinary_reject_unwired_append(external)
    if external is None:
        return None
    env = external['backend']['environment']
    if 'HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES' not in env:
        return None
    raw = env['HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES']
    try:
        if type(raw) is not str or not 0 < len(raw) <= 16 * 1024:
            raise ValueError()
        profiles = json.loads(raw)
        if (type(profiles) is not list or not 1 <= len(profiles) <= 16
                or json.dumps(profiles,sort_keys=True,separators=(',',':'),ensure_ascii=True) != raw):
            raise ValueError()
        authority = external['authority_sha256']
        if type(authority) is not str or not re.fullmatch(r'[a-f0-9]{64}',authority):
            raise ValueError()
        references = []
        previous = ''
        import ipaddress
        for profile in profiles:
            if (type(profile) is not dict or set(profile) != {
                    'version','kind','key','server','exportPath','filesystemRoot','minor',
                    'security','rootHandleSha256','markerSha256'}
                    or type(profile['version']) is not int or profile['version'] != 2
                    or profile['kind'] != 'nfs4-readonly'
                    or type(profile['minor']) is not int or profile['minor'] != 2
                    or profile['security'] != 'sys'
                    or type(profile['key']) is not str
                    or not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}',profile['key'])
                    or profile['key'] <= previous
                    or type(profile['server']) is not str
                    or str(ipaddress.IPv4Address(profile['server'])) != profile['server']
                    or int(profile['server'].split('.')[0]) in (0,127)
                    or int(profile['server'].split('.')[0]) >= 224):
                raise ValueError()
            for field in ('exportPath','filesystemRoot'):
                value = profile[field]
                if (type(value) is not str or len(value) > 255
                        or not re.fullmatch(r'/(?:[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*)?',value)
                        or any(part in ('.','..') for part in value.split('/'))):
                    raise ValueError()
            for field in ('rootHandleSha256','markerSha256'):
                if type(profile[field]) is not str or not re.fullmatch(r'[a-f0-9]{64}',profile[field]):
                    raise ValueError()
            stable = ['nfs-v1',profile['key'],profile['server'],profile['exportPath'],
                      profile['filesystemRoot'],profile['minor'],profile['security'],
                      profile['rootHandleSha256'],profile['markerSha256']]
            source_identity = 'nfs-v1:' + hashlib.sha256(
                json.dumps(stable,separators=(',',':'),ensure_ascii=True).encode('ascii')).hexdigest()
            references.append({'source_key':profile['key'],'source_identity':source_identity,
                               'contents':'reference-only'})
            previous = profile['key']
        return {'nfs_authority_sha256':authority,'nfs_sources':references}
    except (ValueError,TypeError,KeyError,RecursionError):
        raise ConfigError('invalid signed ordinary NFS reference inventory') from None


def ordinary_ssd_nfs_wrapper_paths(external):
    """Pin only the local signed wrapper, never its NFS export child."""
    evidence = ordinary_ssd_nfs_references(external)
    if evidence is None:
        return []
    all_paths = ordinary_ssd_external_paths(external)
    wrappers = []
    for item in evidence['nfs_sources']:
        key = item['source_key']
        wrapper = '/mnt/homecloud-external/' + key
        target = '/external-libraries/' + key
        rows = [bind for bind in external['backend']['volumes']
                if bind.get('source') == wrapper or bind.get('target') == target]
        if (len(rows) != 1 or rows[0].get('source') != wrapper
                or rows[0].get('target') != target or rows[0].get('read_only') is not True
                or any(path != wrapper and (path.startswith(wrapper+'/') or wrapper.startswith(path+'/'))
                       for path in all_paths)):
            raise ConfigError('ordinary recovery NFS wrapper differs from signed readonly bind')
        wrappers.append(wrapper)
    return wrappers


def ordinary_ssd_data_roots(inventory, external):
    roots = {inventory[role][key] for role in ('ssd','hdd','upload') for key in ('mount','data')}
    roots.update(set(ordinary_ssd_external_paths(external)) - set(ordinary_ssd_nfs_wrapper_paths(external)))
    return sorted(roots)


def ordinary_ssd_external_entries(external):
    if external is None:
        return []
    raw = external['backend']['environment']['HOMECLOUD_EXTERNAL_LIBRARY_SOURCES']
    if type(raw) is not str or not 0 < len(raw) <= 16 * 1024:
        raise ConfigError('invalid signed ordinary external source inventory')
    entries = json.loads(raw)
    nfs = ordinary_ssd_nfs_references(external)
    if (type(entries) is not list or not (0 if nfs else 1) <= len(entries) <= 16
            or any(type(entry) is not dict or set(entry) != {
                'key','root','source','filesystemType','filesystemRoot','filesystemUuid',
                'device','inode','birthtimeNs',
            } or type(entry['key']) is not str or not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}',entry['key'])
                or entry['root'] != '/external-libraries/' + entry['key'] for entry in entries)):
        raise ConfigError('invalid signed ordinary external source inventory')
    keys = [entry['key'] for entry in entries]
    if (keys != sorted(set(keys)) or (nfs is not None and (len(keys)+len(nfs['nfs_sources']) > 16
            or set(keys) & {item['source_key'] for item in nfs['nfs_sources']}))):
        raise ConfigError('ordinary external source keys are not canonical')
    return entries


def ordinary_ssd_live_sources(external, entries):
    """Use only the qualified, readonly browse bind for each enrolled source."""
    import recovery_storage as storage

    targets = {entry['root']:entry['key'] for entry in entries}
    paths = {}
    if external is not None:
        ordinary_ssd_external_paths(external)
        for bind in external['backend']['volumes']:
            target = bind.get('target')
            if target not in targets:
                continue
            key = targets[target]
            try:
                source = storage.clean_path(bind['source'])
            except (KeyError,storage.StorageError):
                raise ConfigError('invalid ordinary external live source path') from None
            if (key in paths or source in paths.values() or source.startswith('//')
                    or bind.get('read_only') is not True):
                raise ConfigError('ordinary external live source is not the unique readonly bind')
            paths[key] = source
    if len(targets) != len(entries) or set(paths) != set(targets.values()):
        raise ConfigError('ordinary external live source inventory differs')
    return paths


def qualify_user_upload_recovery_config(environment, *, verify_physical=False):
    """Read-only plan, not permission to run backup, restore or Compose.

    The caller's verified locks and manifest handoff remain mandatory. Use
    the installed signed worker's SSD contract, including its preflight
    renderer; do not make a second independent interpretation of SSD ON.
    """
    import recovery_storage as storage

    try:
        manual = read_manual_ssd_recovery_intent(environment)
        runtime, manifest = storage.verify_user_recovery_identity(
            environment, include_manifest=True,
        )
        if manual is not None and (runtime.get('UPDATE_CHANNEL'), runtime.get('COMPOSE_PROJECT_NAME'),
                                   manifest.get('manifest_sha256')) != (
                manual['channel'], manual['project'], manual['manifest_sha256']):
            raise ConfigError('manual SSD recovery differs from the signed installed identity')
        root = storage.user_recovery_runtime_root(environment)
        config_dir = storage.RELEASE_MAINTENANCE_ROOT.parent
        if str(config_dir / 'runtime.env') != USER_RUNTIME_ENV:
            raise ConfigError('unexpected recovery configuration authority')
        relative = 'deploy/user/update-worker.py'
        raw = signed_recovery_source(storage, root, manifest, relative)
        worker = {'__name__': 'homecloud_signed_recovery_worker',
                  '__file__': str(root / relative)}
        exec(compile(raw, str(root / relative), 'exec'), worker)
        if (worker.get('CONFIG_PATH') != config_dir / 'update-worker.json'
                or not callable(worker.get('read_upload_lifecycle_contract'))
                or not callable(worker.get('read_upload_lifecycle_inventory'))
                or not isinstance(worker.get('Refusal'), type)
                or not issubclass(worker['Refusal'], Exception)):
            raise ConfigError('installed worker lacks SSD recovery capability')

        config = {'compose_project_dir': str(root),
                  'runtime_env': USER_RUNTIME_ENV}
        if runtime.get('UPDATE_CHANNEL') == 'test':
            config['channel'] = 'test'
        read_contract = worker['read_upload_lifecycle_contract']
        read_inventory = worker['read_upload_lifecycle_inventory']
        try:
            contract = read_contract(config, manifest)
            inventory_root, inventory, inventory_raw = read_inventory()
        except worker['Refusal']:
            raise ConfigError('SSD recovery contract refused') from None
        if (inventory_root != config_dir
                or hashlib.sha256(inventory_raw).hexdigest()
                    != contract['inventory_sha256']
                or inventory['ssd']['data'] != runtime['SSD_DB_DIR']
                or inventory['hdd']['data'] != runtime['HDD_STORAGE_DIR']):
            raise ConfigError('SSD recovery inventory/runtime mismatch')

        if manual is not None and contract != manual['upload_contract']:
            raise ConfigError('manual SSD recovery differs from the qualified upload receipt')

        if 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' in environment:
            handoff = environment['HOMECLOUD_RECOVERY_UPLOAD_CONTRACT']
            raw_dir = environment.get('HOMECLOUD_UPDATE_CHECKPOINT_DIR', '')
            checkpoint = Path(raw_dir)
            parent = storage.RELEASE_UPDATER_ROOT / 'checkpoints'

            if (environment.get('HOMECLOUD_CONFIG_MODE') != 'user-recovery-v1'
                    or contract['mode'] != 'on'
                    or handoff != json.dumps(contract, sort_keys=True,
                                             separators=(',', ':'))
                    or str(checkpoint) != raw_dir
                    or checkpoint.parent != parent
                    or not re.fullmatch(r'[a-f0-9]{64}', checkpoint.name)
                    or environment.get('BACKUP_DIR') != raw_dir):
                raise ConfigError('SSD checkpoint handoff mismatch')

            for candidate in (parent, checkpoint):
                storage.qualified_state_path(candidate)
                if stat.S_IMODE(candidate.lstat().st_mode) != 0o700:
                    raise ConfigError('SSD checkpoint destination is not private')

        argv = user_compose_command(root)
        for name in USER_COMPOSE_FILES:
            signed_recovery_source(storage, root, manifest, name)
        upload_mount = None
        physical = None
        if contract['mode'] == 'on':
            if contract['override'] != str(config_dir / 'upload-ssd.compose.json'):
                raise ConfigError('unexpected SSD recovery override')
            upload_mount = inventory['upload']['mount']
            argv.extend(('-f', contract['override']))
            if verify_physical:
                preflight = load_signed_recovery_preflight(storage, root, manifest)
                try:
                    physical = storage.qualify_upload_physical(inventory, preflight)
                except (preflight['Refusal'], storage.StorageError):
                    raise ConfigError('SSD physical qualification refused') from None
        elif contract['mode'] != 'off' or 'upload' in inventory or contract['override'] is not None:
            raise ConfigError('invalid SSD recovery mode')

        external = None
        external_key = 'HOMECLOUD_RECOVERY_EXTERNAL_COMPOSE_SHA256'
        authority_key = 'HOMECLOUD_RECOVERY_EXTERNAL_AUTHORITY_SHA256'
        fixed_path = config_dir / 'external-libraries.compose.json'
        expected_external = manual['external'] if manual is not None else None
        profile_present = (os.path.lexists(fixed_path) or os.path.lexists(config_dir / 'external-libraries.json')
                           or os.path.lexists(config_dir / 'external-libraries-nfs.json')
                           or os.path.lexists(config_dir / 'external-libraries-nfs-append.json'))
        if manual is not None and profile_present and expected_external is None:
            raise ConfigError('manual SSD recovery omits the locally enrolled external library')
        if (expected_external is not None or external_key in environment or authority_key in environment
                or profile_present):
            qualify_external = worker.get('qualified_external_compose')
            if not callable(qualify_external) or contract['mode'] != 'on':
                raise ConfigError('signed recovery lacks external library support')
            try:
                external = (qualify_external(config, manifest, append_qualification=True)
                            if (manual is not None or 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' in environment) and os.path.lexists(config_dir / 'external-libraries-nfs-append.json')
                            else qualify_external(config, manifest))
            except worker['Refusal']:
                raise ConfigError('external library recovery mount qualification refused') from None
            expected_overlay = (expected_external['overlay_sha256'] if manual is not None
                                else environment.get(external_key))
            expected_authority = (expected_external['authority_sha256'] if manual is not None
                                  else environment.get(authority_key))
            if (external is None or external['path'] != str(fixed_path)
                    or external['sha256'] != expected_overlay
                    or external.get('authority_sha256') != expected_authority
                    or external['ssd'] != contract):
                raise ConfigError('external library handoff differs from signed authority' if manual is not None
                                  else 'external library checkpoint handoff differs from signed authority')
            argv.extend(('-f', str(fixed_path)))

        site_edge=qualified_recovery_site_edge(environment,worker=worker,manifest=manifest,root=root)
        if site_edge is not None:argv.extend(('-f',site_edge[3]['path']))

        # Re-read local authority after the signed Compose files and the plan
        # have been checked. No Compose or host mutation is performed here.
        try:
            if read_contract(config, manifest) != contract:
                raise ConfigError('SSD recovery contract changed')
        except worker['Refusal']:
            raise ConfigError('SSD recovery contract refused') from None
        if storage.verify_user_recovery_identity(environment, include_manifest=True) != (runtime, manifest):
            raise ConfigError('recovery handoff changed during qualification')
        storage.verify_user_recovery_locks(environment)
        plan = {
            'format': 'homecloud-upload-recovery-plan-v1',
            'manifest_sha256': manifest['manifest_sha256'],
            'runtime_sha256': environment['HOMECLOUD_RECOVERY_RUNTIME_SHA256'],
            'upload_contract': contract,
            'upload_mount': upload_mount,
            'compose_argv': argv,
        }
        if external is not None:
            try:
                if (qualify_external(config,manifest,append_qualification=True) if 'append_writer' in external
                    else qualify_external(config,manifest)) != external:
                    raise ConfigError('external library checkpoint authority changed')
            except worker['Refusal']:
                raise ConfigError('external library checkpoint qualification refused') from None
            plan['external_override'] = external['path']
            if 'authority_sha256' in external:
                plan['external_authority_sha256'] = external['authority_sha256']
        if verify_physical:
            plan['upload_physical'] = physical
        if manual is None and external is not None and 'append_writer' in external:
            if ('HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' not in environment or
                    ORDINARY_APPEND_GENERATION not in environment):
                raise ConfigError('NFS append update checkpoint requires exact generation handoff')
            append=ordinary_ssd_append_reference_inventory(external)
            legacy=append['legacy']
            if not legacy['backend']['volumes']:legacy=None
            wrappers=ordinary_ssd_nfs_wrapper_paths(legacy)
            plan['checkpoint_nfs_reference']=append['reference']
            plan['checkpoint_nfs_wrapper_paths']=sorted(set(wrappers+append['nas_wrapper_paths']+[append['ipc_path']]))
            plan['checkpoint_external_paths']=sorted(set(ordinary_ssd_external_paths(legacy))-set(wrappers))
        if manual is not None:
            if read_manual_ssd_recovery_intent(environment) != manual:
                raise ConfigError('manual SSD recovery handoff changed during qualification')
            plan['manual_ssd_intent'] = manual
            if manual['action'] != 'admission':
                append = ordinary_ssd_append_reference_inventory(external)
                legacy = append['legacy'] if append is not None else external
                if append is not None and not legacy['backend']['volumes']:
                    legacy=None
                plan['manual_data_roots'] = ordinary_ssd_data_roots(inventory, legacy)
                nfs = ordinary_ssd_nfs_references(legacy)
                wrappers = ordinary_ssd_nfs_wrapper_paths(legacy)
                plan['manual_external_paths'] = sorted(set(ordinary_ssd_external_paths(legacy))-set(wrappers))
                if append is not None:
                    nfs=append['reference']
                    # Both NFS wrappers and the dedicated local IPC path are
                    # protected from backup destinations, keys and writer scans.
                    wrappers=sorted(set(wrappers+append['nas_wrapper_paths']+[append['ipc_path']]))
                if nfs is not None:
                    plan['manual_nfs_reference'] = nfs
                    plan['manual_nfs_wrapper_paths'] = wrappers
                plan['manual_external_entries'] = ordinary_ssd_external_entries(legacy)
                plan['manual_live_sources'] = ordinary_ssd_live_sources(legacy,plan['manual_external_entries'])
        return plan
    except (OSError, ValueError, KeyError, TypeError, SyntaxError) as error:
        if isinstance(error, ConfigError):
            raise
        raise ConfigError('SSD recovery configuration refused') from None


USER_BACKUP_POLICY_REQUIRED = frozenset((
    'BACKUP_PRODUCTION_DIR',
    'BACKUP_OFFSITE_DIR',
    'BACKUP_OFFSITE_CONFIRMED',
    'BACKUP_WRITE_BARRIER_CONFIRMED',
    'BACKUP_AGE_RECIPIENTS_FILE',
))

USER_BACKUP_POLICY_OPTIONAL = frozenset((
    'BACKUP_AGE_IDENTITY_FILE',
    'BACKUP_RETAIN_COUNT',
    'BACKUP_RETENTION_DAYS',
))

USER_BACKUP_POLICY_PATH_KEYS = frozenset((
    'BACKUP_PRODUCTION_DIR',
    'BACKUP_OFFSITE_DIR',
    'BACKUP_AGE_RECIPIENTS_FILE',
    'BACKUP_AGE_IDENTITY_FILE',
))


def parse_user_backup_policy(raw, *, ordinary_ssd=False):
    """Accept only backup policy keys; never interpret shell syntax."""
    if not raw.endswith(bytes((10,))):
        raise ConfigError('invalid backup policy format')

    try:
        lines = raw.decode('utf-8').split('\n')
    except UnicodeError:
        raise ConfigError(
            'invalid backup policy encoding'
        ) from None

    allowed = (
        USER_BACKUP_POLICY_REQUIRED
        | USER_BACKUP_POLICY_OPTIONAL
    )

    if ordinary_ssd:
        allowed |= _ORDINARY_POLICY_REQUIRED

    values = {}

    for line in lines:
        if not line or line.startswith('#'):
            continue

        key, separator, value = line.partition('=')

        if (
            separator != '='
            or key not in allowed
            or key in values
            or not value
        ):
            raise ConfigError(
                'invalid or duplicate backup policy key'
            )

        if key in USER_BACKUP_POLICY_PATH_KEYS or key == 'BACKUP_OFFSITE_MOUNT':
            path = Path(value)

            if (
                not re.fullmatch(
                    r'/[A-Za-z0-9_./-]+', value
                )
                or path == Path('/')
                or not path.is_absolute()
                or os.path.normpath(value) != value
            ):
                raise ConfigError(
                    'invalid backup policy path'
                )

        elif key in (
            'BACKUP_OFFSITE_CONFIRMED',
            'BACKUP_WRITE_BARRIER_CONFIRMED',
        ):
            if value != '1':
                raise ConfigError(
                    'backup policy confirmation required'
                )

        elif key == 'BACKUP_OFFSITE_FILESYSTEM_UUID':
            if not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', value):
                raise ConfigError('invalid ordinary offsite filesystem UUID')

        elif not re.fullmatch(r'[0-9]{1,9}', value):
            raise ConfigError(
                'invalid backup retention value'
            )

        values[key] = value

    if not USER_BACKUP_POLICY_REQUIRED.issubset(values):
        raise ConfigError('incomplete backup policy')

    if ordinary_ssd and not _ORDINARY_POLICY_REQUIRED.issubset(values):
        raise ConfigError('ordinary SSD backup policy requires independent mounted offsite authority and verification identity')

    values.setdefault('BACKUP_RETAIN_COUNT', '7')
    values.setdefault('BACKUP_RETENTION_DAYS', '30')

    if int(values['BACKUP_RETAIN_COUNT']) < 2:
        raise ConfigError('invalid backup retention count')

    return values



_ORDINARY_POLICY_REQUIRED = frozenset((
    'BACKUP_OFFSITE_MOUNT', 'BACKUP_OFFSITE_FILESYSTEM_UUID',
    'BACKUP_AGE_IDENTITY_FILE',
))


def load_ordinary_ssd_recovery_config(environment, *, action, generation):
    """Qualify local ordinary-only policy, without creating files or starting tools.

    This context is not a writer fence. Only the matching caller's explicit
    action may use it; a generic legacy/checkpoint intake still refuses it.
    """
    import recovery_storage as storage

    if action not in ('backup', 'validate', 'restore'):
        raise ConfigError('explicit ordinary backup, validate or restore action required')
    intent = read_manual_ssd_recovery_intent(environment, action=action, generation=generation)
    try:
        plan = qualify_user_upload_recovery_config(environment, verify_physical=True)
        if (plan.get('manual_ssd_intent') != intent or not plan.get('upload_physical')
                or plan.get('manifest_sha256') != intent['manifest_sha256']
                or plan.get('runtime_sha256') != intent['runtime_sha256']
                or ('external_override' in plan) != (intent['external'] is not None)
                or not plan.get('manual_data_roots')):
            raise ConfigError('ordinary SSD recovery physical scope refused')
        runtime, manifest = storage.verify_user_recovery_identity(environment, include_manifest=True)
        root = storage.user_recovery_runtime_root(environment)
        if (manifest.get('manifest_sha256'), runtime.get('COMPOSE_PROJECT_NAME'),
                runtime.get('UPDATE_CHANNEL')) != (intent['manifest_sha256'], intent['project'], intent['channel']):
            raise ConfigError('ordinary SSD recovery signed identity changed')
        policy_path = storage.RELEASE_MAINTENANCE_ROOT.parent / 'recovery-policy.env'

        def read_policy():
            return storage.read_user_recovery_file(policy_path, 0o600, storage.BACKUP_STATE_GID, 16384)

        raw = read_policy()
        policy = parse_user_backup_policy(raw, ordinary_ssd=True)

        wrappers = tuple(Path(storage.clean_path(path)) for path in plan.get('manual_nfs_wrapper_paths',()))

        def canonical_path(value):
            if type(value) is not str or os.path.normpath(value) != value:
                raise ConfigError('noncanonical ordinary recovery path')
            path = Path(value)
            if (not path.is_absolute() or path == Path('/') or '..' in path.parts
                    or (storage.reference_safe_writer_path(value,wrappers) if wrappers
                        else path.resolve(strict=False)) != path):
                raise ConfigError('noncanonical ordinary recovery path')
            return path

        def overlaps(left, right):
            return left == right or left in right.parents or right in left.parents

        local = canonical_path(policy['BACKUP_PRODUCTION_DIR'])
        remote = canonical_path(policy['BACKUP_OFFSITE_DIR'])
        mount = canonical_path(policy['BACKUP_OFFSITE_MOUNT'])
        data = tuple(canonical_path(path) for path in plan['manual_data_roots'])
        if any(canonical_path(runtime[key]) not in data for key in ('SSD_DB_DIR','HDD_STORAGE_DIR')):
            raise ConfigError('ordinary recovery data roots differ from signed runtime')
        protected = (root, storage.RELEASE_MAINTENANCE_ROOT.parent,
                     storage.RELEASE_UPDATER_ROOT, *data,
                     *wrappers)
        if ((remote != mount and mount not in remote.parents) or overlaps(local, mount)
                or any(overlaps(destination, hidden) for destination in (local, mount)
                       for hidden in protected)):
            raise ConfigError('ordinary recovery backup root overlaps protected data')
        key_paths = tuple(canonical_path(policy[key]) for key in (
            'BACKUP_AGE_RECIPIENTS_FILE', 'BACKUP_AGE_IDENTITY_FILE'))
        if (key_paths[0] == key_paths[1]
                or any(overlaps(key, hidden) for key in key_paths
                       for hidden in (local, mount, root, storage.RELEASE_UPDATER_ROOT, *data,
                                      *wrappers))):
            raise ConfigError('ordinary recovery keys overlap protected data')

        preflight = load_signed_recovery_preflight(storage, root, manifest)
        offsite = storage.qualify_ordinary_offsite(
            local, remote, mount, policy['BACKUP_OFFSITE_FILESYSTEM_UUID'], protected, preflight,
            data_paths=data, key_paths=key_paths, writable=action == 'backup',
        )
        if read_policy() != raw:
            raise ConfigError('ordinary SSD recovery policy changed')
        if (storage.verify_user_recovery_identity(environment, include_manifest=True) != (runtime, manifest)
                or read_manual_ssd_recovery_intent(environment, action=action, generation=generation) != intent):
            raise ConfigError('ordinary SSD recovery handoff changed')
        configuration = user_recovery_runtime_config(runtime, root)
        configuration['COMPOSE_FILE'] += ':' + intent['upload_contract']['override']
        if 'external_override' in plan:
            configuration['COMPOSE_FILE'] += ':' + plan['external_override']
        configuration.update(policy)
        return {'intent':intent, 'configuration':configuration, 'plan':plan,
                'compose_argv':plan['compose_argv'], 'offsite':offsite,
                'policy_sha256':hashlib.sha256(raw).hexdigest()}
    except (OSError, ValueError, KeyError, TypeError, SyntaxError) as error:
        if isinstance(error, ConfigError):
            raise
        raise ConfigError('ordinary SSD recovery policy or offsite authority refused') from None



ORDINARY_VALIDATION_STAGE_FD = 'HOMECLOUD_ORDINARY_VALIDATION_STAGE_FD'
ORDINARY_VALIDATION_STAGE_FORMAT = 'homecloud-ordinary-validation-stage-v1'
_ORDINARY_STAGE_NAME = 'homecloud-ordinary-application-stage'


def ordinary_validation_stage_identity(path, approved):
    """Prove the selected application stage stays in the admitted private workspace."""
    import recovery_storage as storage
    from restore_storage import external_mount_id
    local = Path(approved['configuration']['BACKUP_PRODUCTION_DIR'])
    if (path.parent.parent != local or path.name != 'plain'
            or path.resolve(strict=True) != path
            or not re.fullmatch(r'\.ordinary-validate-[A-Za-z0-9_]{8,48}',path.parent.name)):
        raise ConfigError('invalid ordinary validation stage directory')
    for candidate in (local,path.parent,path):
        storage.qualified_state_path(candidate)
        fd = os.open(candidate,os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
                    or stat.S_IMODE(info.st_mode) != 0o700
                    or storage.inode_identity(candidate.lstat()) != storage.inode_identity(info)):
                raise ConfigError('ordinary validation stage directory is not private')
            observed = [info.st_dev,info.st_ino,external_mount_id(fd)]
            safe = approved['offsite']['local_identity']
            if (candidate == local and observed != safe
                    or candidate != local and (observed[0],observed[2]) != (safe[0],safe[2])):
                raise ConfigError('ordinary validation stage escaped the approved workspace')
        finally:
            os.close(fd)
    return observed


def _ordinary_validation_stage_record(approved, path, generation, *, action='validate', receipt_sha256=None,
                                     stage_directory_fd=None):
    if (action not in ('validate','restore')
            or (action == 'validate' and (receipt_sha256 is not None or stage_directory_fd is not None))
            or (action == 'restore' and (type(receipt_sha256) is not str
                                        or not _MANUAL_HASH.fullmatch(receipt_sha256)
                                        or type(stage_directory_fd) is not int or stage_directory_fd < 3))):
        raise ConfigError('explicit read-only validation stage authority required')
    if (approved['intent']['action'],approved['intent']['generation']) != (action,generation):
        raise ConfigError('ordinary validation stage action differs')
    if not _MANUAL_GENERATION.fullmatch(generation) or not _MANUAL_HASH.fullmatch(approved['policy_sha256']):
        raise ConfigError('ordinary validation stage identity differs')
    intent = json.dumps(approved['intent'],sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')
    plan = json.dumps(approved['plan'],sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')
    stage_identity = ordinary_validation_stage_identity(path,approved)
    if action == 'restore':
        from restore_storage import external_mount_id
        info = os.fstat(stage_directory_fd)
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) != 0o700
                or [info.st_dev,info.st_ino,external_mount_id(stage_directory_fd)] != stage_identity):
            raise ConfigError('ordinary restore stage descriptor differs from approved workspace')
    return {
        'format':ORDINARY_VALIDATION_STAGE_FORMAT,'action':action,'generation':generation,
        **({'purpose':'isolated-sql-preflight','receipt_sha256':receipt_sha256,
            'stage_directory_fd':stage_directory_fd}
           if action == 'restore' else {}),
        'stage':str(path),'stage_identity':stage_identity,
        'policy_sha256':approved['policy_sha256'],'intent_sha256':hashlib.sha256(intent).hexdigest(),
        'plan_sha256':hashlib.sha256(plan).hexdigest(),
    }


def _ordinary_stage_seals(fcntl):
    if sys.platform != 'linux' or not all(hasattr(fcntl,name) for name in (
            'F_ADD_SEALS','F_GET_SEALS','F_SEAL_SEAL','F_SEAL_SHRINK','F_SEAL_GROW','F_SEAL_WRITE',
            'F_DUPFD_CLOEXEC')):
        raise ConfigError('ordinary validation requires Linux sealed descriptors')
    return fcntl.F_SEAL_SEAL | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE


@contextmanager
def seal_ordinary_validation_stage(environment, approved, path, *, generation, action='validate', receipt_sha256=None,
                                     stage_directory_fd=None):
    """Pass an already provisionally verified app stage to the SQL validator.

    The lease is validation-only and never authorizes backup, restore, a
    writer fence, or any of the legacy/update-checkpoint config routes.
    """
    import fcntl

    original = fd = None
    try:
        if ORDINARY_VALIDATION_STAGE_FD in environment or 'BACKUP_DIR' in environment:
            raise ConfigError('ordinary validation stage already selected')
        if not hasattr(os,'memfd_create') or load_ordinary_ssd_recovery_config(
                environment,action=action,generation=generation) != approved:
            raise ConfigError('ordinary validation stage authority changed')
        record = _ordinary_validation_stage_record(approved,Path(path),generation,action=action,
                                                   receipt_sha256=receipt_sha256,stage_directory_fd=stage_directory_fd)
        blob = json.dumps(record,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')
        if not 0 < len(blob) <= 4096:
            raise ConfigError('ordinary validation stage record is too large')
        seals = _ordinary_stage_seals(fcntl)
        original = os.memfd_create(_ORDINARY_STAGE_NAME,os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
        os.fchmod(original,0o400)
        if os.write(original,blob) != len(blob):
            raise ConfigError('ordinary validation stage record write incomplete')
        fcntl.fcntl(original,fcntl.F_ADD_SEALS,seals)
        fd = fcntl.fcntl(original,fcntl.F_DUPFD_CLOEXEC,10)
        values = {**environment,ORDINARY_VALIDATION_STAGE_FD:str(fd),'BACKUP_DIR':str(path)}
    except (OSError, ValueError, TypeError, KeyError) as error:
        if fd is not None: os.close(fd)
        if original is not None: os.close(original)
        if isinstance(error, ConfigError): raise
        raise ConfigError('ordinary validation stage creation refused') from None
    os.close(original)
    try:
        yield values,fd
    finally:
        os.close(fd)


def read_ordinary_validation_stage(environment, *, generation, action='validate', receipt_sha256=None,
                                     stage_directory_fd=None):
    """Revalidate the kernel-sealed lease under the same signed worker locks."""
    import fcntl
    import recovery_storage as storage

    raw = environment.get(ORDINARY_VALIDATION_STAGE_FD)
    if (type(generation) is not str or not _MANUAL_GENERATION.fullmatch(generation)
            or type(raw) is not str or not re.fullmatch(r'[1-9][0-9]{1,8}',raw)):
        raise ConfigError('invalid ordinary validation stage authority')
    fd = int(raw)
    try:
        locks=storage.verify_user_recovery_locks(environment)
        if fd in locks or (stage_directory_fd is not None and stage_directory_fd in (*locks,fd)):
            raise ConfigError('ordinary stage aliases a worker lock')
        seals = _ordinary_stage_seals(fcntl)
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 0 or info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) != 0o400 or not 1 <= info.st_size <= 4096
                or os.readlink(f'/proc/self/fd/{fd}') != f'/memfd:{_ORDINARY_STAGE_NAME} (deleted)'
                or fcntl.fcntl(fd,fcntl.F_GET_SEALS) != seals):
            raise ConfigError('ordinary validation stage descriptor is unsafe')
        data = os.pread(fd,info.st_size+1,0)
        approved = load_ordinary_ssd_recovery_config(environment,action=action,generation=generation)
        path = Path(environment['BACKUP_DIR'])
        expected = _ordinary_validation_stage_record(approved,path,generation,action=action,
                                                     receipt_sha256=receipt_sha256,stage_directory_fd=stage_directory_fd)
        if data != json.dumps(expected,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii'):
            raise ConfigError('ordinary validation stage differs from sealed authority')
        return {**approved,'configuration':{**approved['configuration'],'BACKUP_DIR':str(path)}}
    except (OSError, ValueError, TypeError, KeyError) as error:
        if isinstance(error, ConfigError): raise
        raise ConfigError('ordinary validation stage receipt refused') from None


REPLACEMENT_CUTOVER_APPROVAL_FORMAT = 'homecloud-replacement-cutover-approval-v1'
REPLACEMENT_CUTOVER_JOURNAL_FORMAT = 'homecloud-replacement-cutover-journal-v1'
REPLACEMENT_CUTOVER_PHASES = (
    'PREPARED','COPIED_VERIFIED','PROFILE_PUBLISHED','OVERLAY_VERIFIED','RECONCILED',
)
_REPLACEMENT_SOURCE_FIELDS = {'filesystemUuid','filesystemRoot','filesystemType','inode','birthtimeNs'}
_REPLACEMENT_JOURNAL_MAX = 16384


def _replacement_canonical(record):
    return json.dumps(record,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')+b'\n'


def _replacement_hash(value):
    return type(value) is str and _MANUAL_HASH.fullmatch(value) is not None


def _replacement_integer(value, *, low, high, signed=False):
    return (type(value) is str and re.fullmatch(r'-?[1-9][0-9]{0,19}' if signed else r'[1-9][0-9]{0,19}',value)
            is not None and low <= int(value) <= high)


def _replacement_stable_source(record, *, replacement):
    if (type(record) is not dict or set(record) != _REPLACEMENT_SOURCE_FIELDS
            or type(record['filesystemUuid']) is not str
            or re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',record['filesystemUuid']) is None
            or record['filesystemType'] not in ('ext4','xfs')
            or type(record['filesystemRoot']) is not str):
        raise ConfigError('invalid replacement stable source identity')
    root = record['filesystemRoot']
    if (not root.startswith('/') or root.startswith('//') or os.path.normpath(root) != root
            or len(root) > 255 or any(ord(char) < 32 or ord(char) > 126 or char == '\\' for char in root)
            or (replacement and root != '/')
            or not _replacement_integer(record['inode'],low=-2**63,high=2**63-1,signed=True)
            or not _replacement_integer(record['birthtimeNs'],low=1,high=2**63-1)):
        raise ConfigError('unsafe replacement filesystem identity')


def replacement_cutover_approval(scope):
    """Closed immutable approval shape; caller authenticates root-local provenance."""
    hashes = {'runtime_sha256','manifest_sha256','offsite_reference_sha256',
              'old_profile_sha256','desired_profile_sha256','old_overlay_sha256','desired_overlay_sha256'}
    if (type(scope) is not dict or set(scope) != hashes | {
            'format','attempt','channel','project','generation','source_key','old_source','new_source','new_descriptor'}
            or scope['format'] != REPLACEMENT_CUTOVER_APPROVAL_FORMAT
            or type(scope['attempt']) is not str or re.fullmatch(r'[a-f0-9]{32}',scope['attempt']) is None
            or scope['channel'] not in ('release','test')
            or type(scope['project']) is not str or re.fullmatch(r'[a-z][a-z0-9-]{1,30}',scope['project']) is None
            or scope['project'] in ('homecloud-preview','homecloud','docker','test')
            or type(scope['generation']) is not str or _MANUAL_GENERATION.fullmatch(scope['generation']) is None
            or type(scope['source_key']) is not str or re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}',scope['source_key']) is None
            or not all(_replacement_hash(scope[key]) for key in hashes)
            or scope['old_profile_sha256'] == scope['desired_profile_sha256']
            or scope['old_overlay_sha256'] == scope['desired_overlay_sha256']):
        raise ConfigError('invalid replacement cutover approval')
    _replacement_stable_source(scope['old_source'],replacement=False)
    _replacement_stable_source(scope['new_source'],replacement=True)
    descriptor = scope['new_descriptor']
    if (scope['old_source']['filesystemUuid'] == scope['new_source']['filesystemUuid']
            or type(descriptor) is not dict or set(descriptor) != {'device','inode','mount_id'}
            or not _replacement_integer(descriptor['device'],low=1,high=2**64-1)
            or descriptor['inode'] != scope['new_source']['inode']
            or type(descriptor['mount_id']) is not int or not 1 <= descriptor['mount_id'] <= 2**63-1):
        raise ConfigError('replacement must use distinct approved physical identity')
    raw = _replacement_canonical(scope)
    if len(raw) >= _REPLACEMENT_JOURNAL_MAX:
        raise ConfigError('replacement approval exceeds journal bound')
    return json.loads(raw)


def _replacement_evidence(scope,phase,evidence):
    if phase not in REPLACEMENT_CUTOVER_PHASES:
        raise ConfigError('unknown replacement journal phase')
    fields = {'profile_sha256','overlay_sha256'}
    if phase != 'PREPARED':
        fields.add('receipt_sha256')
    profile = 'old_profile_sha256' if phase in ('PREPARED','COPIED_VERIFIED') else 'desired_profile_sha256'
    overlay = 'desired_overlay_sha256' if phase in ('OVERLAY_VERIFIED','RECONCILED') else 'old_overlay_sha256'
    if (type(evidence) is not dict or set(evidence) != fields
            or not all(_replacement_hash(value) for value in evidence.values())
            or (evidence['profile_sha256'],evidence['overlay_sha256']) != (scope[profile],scope[overlay])):
        raise ConfigError('replacement phase evidence differs from approved observation')
    return dict(evidence)


def _replacement_journal_file(phase):
    return f'{REPLACEMENT_CUTOVER_PHASES.index(phase)+1:02d}-{phase}.json'


@contextmanager
def replacement_cutover_journal(environment,directory,scope,*,target_fd,
                                 revalidate_target,revalidate_approval,observe_current):
    """Inert, one-attempt journal under both inherited signed recovery OFDs.

    A future admitted caller must independently verify the separately root-
    approved old/desired profile, overlay, offsite reference and new extent.
    The observer returns current independently checked profile/overlay digests;
    later phase receipt digests bind completed effects, not permission to act.
    Callbacks must revalidate/raise, never infer authority from archive metadata.

    Only this live context that successfully creates PREPARED can advance.
    Reopening historical/foreign/partial receipts permits forensic read only,
    never resume, inference of an interrupted effect, retry, or publication.
    RECONCILED attests the safe pinned cut after old grant invalidation, never
    automatic old guest URL/ACL resurrection. This helper writes no profile,
    overlay, source data, database or service state.
    """
    import recovery_storage as storage
    from restore_storage import external_mount_id
    from uuid import uuid4

    approved = replacement_cutover_approval(scope)
    scope_raw = _replacement_canonical(approved)
    env = dict(environment)
    if (env.get('HOMECLOUD_CONFIG_MODE') != 'user-recovery-v1'
            or any(key in env for key in _MANUAL_CHECKPOINT_KEYS)
            or (env.get('HOMECLOUD_RECOVERY_PROJECT'),env.get('HOMECLOUD_RECOVERY_RUNTIME_SHA256'),
                env.get('HOMECLOUD_RECOVERY_MANIFEST_SHA256')) != (
                    approved['project'],approved['runtime_sha256'],approved['manifest_sha256'])
            or type(target_fd) is not int or target_fd < 3
            or not all(callable(fn) for fn in (revalidate_target,revalidate_approval,observe_current))):
        raise ConfigError('invalid replacement journal signed authority')
    inherited = tuple(storage.verify_user_recovery_locks(env))
    if len(inherited) != 2 or inherited[0] == inherited[1] or target_fd in inherited:
        raise ConfigError('replacement journal requires distinct inherited locks and extent FD')
    runtime,manifest = storage.verify_user_recovery_identity(env,include_manifest=True)
    if (runtime['UPDATE_CHANNEL'],runtime['COMPOSE_PROJECT_NAME'],manifest['manifest_sha256']) != (
            approved['channel'],approved['project'],approved['manifest_sha256']):
        raise ConfigError('replacement journal differs from signed deployment')
    signed = _replacement_canonical([runtime,manifest])
    directory = Path(directory)
    expected_directory = (storage.RELEASE_MAINTENANCE_ROOT.parent/'replacement-cutover'/
                          approved['channel']/approved['project']/approved['source_key'])
    if directory != expected_directory:
        raise ConfigError('replacement journal directory differs from fixed source scope')
    storage.qualified_state_path(directory)
    owner = os.open(directory,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    closed = False
    owned = None

    def acl_safe(fd):
        return not any(name in ('system.posix_acl_access','system.posix_acl_default')
                       for name in os.listxattr(fd))

    def fingerprint(info):
        return (info.st_dev,info.st_ino,info.st_mode,info.st_uid,info.st_gid,info.st_nlink,
                info.st_size,info.st_mtime_ns,info.st_ctime_ns)

    try:
        initial = os.fstat(owner)
        mount = external_mount_id(owner)
        if (owner in inherited or owner == target_fd or not stat.S_ISDIR(initial.st_mode)
                or initial.st_uid != storage.BACKUP_STATE_UID or initial.st_gid != storage.BACKUP_STATE_GID
                or stat.S_IMODE(initial.st_mode) != 0o700 or not acl_safe(owner)):
            raise ConfigError('replacement journal directory not private')

        def root_identity(info):
            return info.st_dev,info.st_ino,info.st_mode,info.st_uid,info.st_gid

        def check():
            if closed:
                raise ConfigError('replacement journal context is closed')
            storage.qualified_state_path(directory)
            if (root_identity(os.fstat(owner)) != root_identity(initial)
                    or root_identity(directory.lstat()) != root_identity(initial)
                    or external_mount_id(owner) != mount or not acl_safe(owner)):
                raise ConfigError('replacement journal root identity changed')
            if (tuple(storage.verify_user_recovery_locks(env)) != inherited
                    or _replacement_canonical(storage.verify_user_recovery_identity(env,include_manifest=True)) != signed):
                raise ConfigError('replacement journal signed authority changed')
            if revalidate_approval(json.loads(scope_raw)) is False or revalidate_target(target_fd) is False:
                raise ConfigError('replacement journal approved scope changed')
            actual = os.fstat(target_fd)
            inode = actual.st_ino if actual.st_ino < 2**63 else actual.st_ino-2**64
            descriptor = {'device':str(actual.st_dev),'inode':str(inode),'mount_id':external_mount_id(target_fd)}
            if (not stat.S_ISDIR(actual.st_mode) or descriptor != approved['new_descriptor']
                    or (actual.st_dev,actual.st_ino)==(initial.st_dev,initial.st_ino)):
                raise ConfigError('replacement journal new descriptor identity differs')

        def read_file(name):
            fd = os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC,dir_fd=owner)
            try:
                info = os.fstat(fd)
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != storage.BACKUP_STATE_UID
                        or info.st_gid != storage.BACKUP_STATE_GID or info.st_nlink != 1
                        or stat.S_IMODE(info.st_mode) != 0o600 or not 0 < info.st_size <= _REPLACEMENT_JOURNAL_MAX
                        or info.st_dev != initial.st_dev or external_mount_id(fd) != mount or not acl_safe(fd)):
                    raise ConfigError('unsafe replacement journal member')
                raw = os.pread(fd,info.st_size+1,0)
                signature = fingerprint(info)
                if (len(raw) != info.st_size or fingerprint(os.fstat(fd)) != signature
                        or fingerprint(os.stat(name,dir_fd=owner,follow_symlinks=False)) != signature):
                    raise ConfigError('replacement journal member changed')
                return raw,signature
            finally:
                os.close(fd)

        def strict_object(items):
            result = dict(items)
            if len(result) != len(items):
                raise ConfigError('duplicate replacement journal field')
            return result

        filenames = [_replacement_journal_file(phase) for phase in REPLACEMENT_CUTOVER_PHASES]

        def read_chain(own_pending=None):
            check()
            directory_before = fingerprint(os.fstat(owner))
            names = set()
            with os.scandir(owner) as directory_entries:
                for entry in directory_entries:
                    if entry.name == own_pending:
                        continue
                    if entry.name not in filenames or len(names) >= len(filenames):
                        raise ConfigError('foreign or interrupted replacement journal entry')
                    names.add(entry.name)
            if names != set(filenames[:len(names)]):
                raise ConfigError('replacement journal phase chain has a gap')
            chain,proofs = [],set()
            previous = None
            for index,name in enumerate(filenames[:len(names)]):
                raw,signature = read_file(name)
                try:
                    record = json.loads(raw.decode('ascii'),object_pairs_hook=strict_object)
                except (ValueError,UnicodeError,RecursionError):
                    raise ConfigError('invalid replacement journal encoding') from None
                phase = REPLACEMENT_CUTOVER_PHASES[index]
                if (type(record) is not dict or set(record) != {
                        'format','scope','sequence','phase','previous_sha256','evidence'}
                        or record['format'] != REPLACEMENT_CUTOVER_JOURNAL_FORMAT
                        or _replacement_canonical(record['scope']) != scope_raw
                        or type(record['sequence']) is not int or record['sequence'] != index+1
                        or record['phase'] != phase or record['previous_sha256'] != previous
                        or raw != _replacement_canonical(record)):
                    raise ConfigError('foreign or altered replacement journal chain')
                evidence = _replacement_evidence(approved,phase,record['evidence'])
                if phase != 'PREPARED':
                    proof = evidence['receipt_sha256']
                    if proof in proofs:
                        raise ConfigError('historical replacement transition receipt reused')
                    proofs.add(proof)
                previous = hashlib.sha256(raw).hexdigest()
                chain.append((raw,signature))
            check()
            if fingerprint(os.fstat(owner)) != directory_before:
                raise ConfigError('replacement journal directory inventory changed during read')
            return chain

        def observation(expected):
            current = observe_current()
            if (type(current) is not dict or set(current) != {'profile_sha256','overlay_sha256'}
                    or current != {key:expected[key] for key in ('profile_sha256','overlay_sha256')}):
                raise ConfigError('replacement current profile/overlay observation differs')

        def append(chain,phase,evidence):
            check()
            evidence = _replacement_evidence(approved,phase,evidence)
            observation(evidence)
            if phase != 'PREPARED' and any(json.loads(raw)['evidence'].get('receipt_sha256') ==
                                          evidence['receipt_sha256'] for raw,_ in chain):
                raise ConfigError('historical replacement transition receipt reused')
            record = {'format':REPLACEMENT_CUTOVER_JOURNAL_FORMAT,'scope':approved,'sequence':len(chain)+1,
                      'phase':phase,'previous_sha256':hashlib.sha256(chain[-1][0]).hexdigest() if chain else None,
                      'evidence':evidence}
            raw = _replacement_canonical(record)
            if len(raw) > _REPLACEMENT_JOURNAL_MAX:
                raise ConfigError('replacement journal member exceeds bound')
            pending = '.pending-' + uuid4().hex
            final = _replacement_journal_file(phase)
            fd = os.open(pending,os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,
                         0o600,dir_fd=owner)
            try:
                view = memoryview(raw)
                while view:
                    written = os.write(fd,view)
                    if written <= 0:
                        raise ConfigError('incomplete replacement journal write')
                    view = view[written:]
                os.fsync(fd)
                os.fsync(owner)
                before = os.fstat(fd)
                if (before.st_uid != storage.BACKUP_STATE_UID or before.st_gid != storage.BACKUP_STATE_GID
                        or stat.S_IMODE(before.st_mode) != 0o600 or before.st_nlink != 1
                        or before.st_dev != initial.st_dev or external_mount_id(fd) != mount or not acl_safe(fd)
                        or before.st_size != len(raw) or os.pread(fd,len(raw)+1,0) != raw
                        or fingerprint(os.fstat(fd)) != fingerprint(before)
                        or fingerprint(os.stat(pending,dir_fd=owner,follow_symlinks=False)) != fingerprint(before)
                        or read_chain(own_pending=pending) != chain):
                    raise ConfigError('replacement journal compare-and-advance refused')
                check()
                observation(evidence)
                os.link(pending,final,src_dir_fd=owner,dst_dir_fd=owner,follow_symlinks=False)
                os.fsync(owner)
                check()
                observation(evidence)
                linked = os.fstat(fd)
                if (linked.st_nlink != 2 or root_identity(linked) != root_identity(before)
                        or any(fingerprint(os.stat(name,dir_fd=owner,follow_symlinks=False)) != fingerprint(linked)
                               for name in (pending,final))):
                    raise ConfigError('replacement journal append identity changed')
                os.unlink(pending,dir_fd=owner)
                os.fsync(owner)
            finally:
                # Any interrupted append leaves its own pending evidence (and
                # any already-linked phase) inert. Never clean foreign phases.
                os.close(fd)
            result = read_chain()
            if result[:-1] != chain or not result or result[-1][0] != raw:
                raise ConfigError('replacement journal append readback differs')
            observation(evidence)
            return result

        class Journal:
            def read(self):
                chain = read_chain()
                if owned is not None and chain != owned:
                    raise ConfigError('owned replacement journal changed')
                return json.loads(chain[-1][0]) if chain else None

            def prepare(self):
                nonlocal owned
                if owned is not None or read_chain():
                    raise ConfigError('historical replacement journal is inert')
                evidence = {'profile_sha256':approved['old_profile_sha256'],
                            'overlay_sha256':approved['old_overlay_sha256']}
                owned = append([], 'PREPARED',evidence)
                return json.loads(owned[-1][0])

            def advance(self,expected_record,next_phase,*,evidence):
                nonlocal owned
                if owned is None:
                    raise ConfigError('historical replacement attempt cannot advance')
                chain = read_chain()
                if (chain != owned or not chain or type(expected_record) is not dict
                        or _replacement_canonical(expected_record) != chain[-1][0]
                        or len(chain) >= len(REPLACEMENT_CUTOVER_PHASES)
                        or next_phase != REPLACEMENT_CUTOVER_PHASES[len(chain)]):
                    raise ConfigError('replacement journal compare-and-advance refused')
                owned = append(chain,next_phase,evidence)
                return json.loads(owned[-1][0])

        check()
        yield Journal()
    finally:
        closed = True
        os.close(owner)


def load_user_backup_config(environment):
    """Resolve an admitted backup configuration, without executing it.

    Authority comes from the verified worker handoff,
    not from ambient recovery variables.
    """
    import recovery_storage as storage

    require_legacy_recovery_intake(environment)
    runtime = storage.verify_user_recovery_identity(
        environment
    )

    policy_path = (
        storage.RELEASE_MAINTENANCE_ROOT.parent
        / 'recovery-policy.env'
    )

    try:
        raw = storage.read_user_recovery_file(
            policy_path,
            0o600,
            storage.BACKUP_STATE_GID,
            16384,
        )
    except (OSError, ValueError):
        raise ConfigError(
            'unsafe or unavailable backup policy'
        ) from None

    policy = parse_user_backup_policy(raw)

    root = storage.USER_RECOVERY_ROOT

    # Validate the same fixed Compose manifest set.
    user_compose_command(root)

    def canonical_path(value):
        path = Path(value)

        if (
            not path.is_absolute()
            or path == Path('/')
            or os.path.normpath(value) != value
            or '..' in path.parts
            or path.resolve(strict=False) != path
        ):
            raise ConfigError(
                'noncanonical backup configuration path'
            )

        return path

    local = canonical_path(
        policy['BACKUP_PRODUCTION_DIR']
    )

    remote = canonical_path(
        policy['BACKUP_OFFSITE_DIR']
    )

    protected = (
        root,
        storage.RELEASE_MAINTENANCE_ROOT.parent,
        storage.RELEASE_UPDATER_ROOT,
        canonical_path(runtime['SSD_DB_DIR']),
        canonical_path(runtime['HDD_STORAGE_DIR']),
    )

    def overlaps(first, second):
        return (
            first == second
            or first.is_relative_to(second)
            or second.is_relative_to(first)
        )

    if overlaps(local, remote):
        raise ConfigError('overlapping backup roots')

    for destination in (local, remote):
        if any(
            overlaps(destination, path)
            for path in protected
        ):
            raise ConfigError(
                'backup root overlaps protected deployment data'
            )

    for key in (
        'BACKUP_AGE_RECIPIENTS_FILE',
        'BACKUP_AGE_IDENTITY_FILE',
    ):
        if key not in policy:
            continue

        path = canonical_path(policy[key])

        if any(
            path == directory
            or path.is_relative_to(directory)
            for directory in (
                local, remote, root,
                protected[-2], protected[-1],
            )
        ):
            raise ConfigError(
                'backup key overlaps protected data'
            )

    result = user_recovery_runtime_config(runtime, root)
    result.update(policy)

    # Refuse if either inherited lock disappeared.
    storage.verify_user_recovery_locks(environment)

    # Internal use only; do not print this mapping.
    return result


def load_user_update_checkpoint_config(environment):
    """Resolve local capture only under both verified worker locks."""
    import recovery_storage as storage

    require_legacy_recovery_intake(environment)
    runtime = storage.verify_user_recovery_identity(environment)
    root = storage.user_recovery_runtime_root(environment)
    user_compose_command(root)

    raw = environment.get('HOMECLOUD_UPDATE_CHECKPOINT_DIR', '')
    path = Path(raw)
    parent = storage.RELEASE_UPDATER_ROOT / 'checkpoints'
    if (str(path) != raw or path.parent != parent or not re.fullmatch(r'[a-f0-9]{64}', path.name)
            or environment.get('BACKUP_DIR') != raw):
        raise ConfigError('invalid update checkpoint destination')

    for candidate in (parent, path):
        storage.qualified_state_path(candidate)
        if stat.S_IMODE(candidate.lstat().st_mode) != 0o700:
            raise ConfigError('update checkpoint destination is not private')

    for protected in (root, Path(runtime['SSD_DB_DIR']), Path(runtime['HDD_STORAGE_DIR'])):
        if protected == path or protected in path.parents or path in protected.parents:
            raise ConfigError('update checkpoint overlaps protected deployment data')

    values = user_recovery_runtime_config(runtime, root)
    if 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' in environment:
        plan = qualify_user_upload_recovery_config(environment)
        mount = Path(plan['upload_mount'])
        if mount == path or mount in path.parents or path in mount.parents:
            raise ConfigError('checkpoint overlaps SSD upload storage')
        values['COMPOSE_FILE'] += ':' + plan['upload_contract']['override']
        if 'external_override' in plan:
            values['COMPOSE_FILE'] += ':' + plan['external_override']
    values['BACKUP_DIR'] = raw
    storage.verify_user_recovery_locks(environment)
    return values


def user_recovery_runtime_config(runtime, root):
    # Fixed SQL identities of the signed user-installer Compose contract.
    validate_share_policy(runtime)
    return {
        **share_policy_values(runtime),
        'DB_NAME': 'homecloud',
        'DB_USER': 'homecloud',
        'DB_PASSWORD': runtime['DB_PASSWORD'],
        'COMPOSE_PROJECT_NAME':
            runtime['COMPOSE_PROJECT_NAME'],
        'COMPOSE_FILE': ':'.join(
            str(root / name)
            for name in USER_COMPOSE_FILES
        ),
        'COMPOSE_PATH_SEPARATOR': ':',
        'COMPOSE_ENV_FILES': '/dev/null',
        'COMPOSE_DISABLE_ENV_FILE': '1',
        'RELEASE_BACKEND_IMAGE':
            runtime['RELEASE_BACKEND_IMAGE'],
        'RELEASE_FRONTEND_IMAGE':
            runtime['RELEASE_FRONTEND_IMAGE'],
        'BACKEND_IMAGE':
            runtime['RELEASE_BACKEND_IMAGE'],
        'SSD_DB_DIR': runtime['SSD_DB_DIR'],
        'HDD_STORAGE_DIR': runtime['HDD_STORAGE_DIR'],
        'STORAGE_PATH': '/storage',
    }


def shell_docker_command(args):
    """Use the same command constructors as Python recovery."""
    if os.environ.get(
        'HOMECLOUD_CONFIG_MODE'
    ) == 'user-recovery-v1':
        if (
            not args
            or args[0].startswith('-')
            or (
                args[0] == 'compose'
                and (
                    len(args) < 2
                    or args[1].startswith('-')
                )
            )
        ):
            raise ConfigError(
                'unsupported user recovery Docker invocation'
            )

    if args and args[0] == 'compose':
        return [*compose_command(), *args[1:]]

    return docker_command(*args)


def exec_shell_docker(args):
    try:
        command = shell_docker_command(args)
        if len(args)>=2 and args[0]=='compose' and args[1] in ('stop','down'):
            close_signed_active_site_edge_for_recovery(os.environ)
    except (ConfigError, OSError):
        print(
            'ERROR: recovery Docker authority refused',
            file=sys.stderr,
        )
        return 2

    try:
        os.execvp(command[0], command)
    except OSError:
        print(
            'ERROR: recovery Docker execution failed',
            file=sys.stderr,
        )
        return 127


if __name__ == '__main__':
    if len(sys.argv) > 1:
        if sys.argv[1] != 'docker':
            print(
                'ERROR: unsupported recovery config action',
                file=sys.stderr,
            )
            sys.exit(2)

        sys.exit(exec_shell_docker(sys.argv[2:]))

    try:
        config = load_config()
        for key in sorted(KEYS | {'COMPOSE_PATH_SEPARATOR', 'COMPOSE_ENV_FILES', 'COMPOSE_DISABLE_ENV_FILE'}):
            if key in config:
                print('export %s=%s' % (key, shlex.quote(config[key])))
    except ConfigError as exc:
        print('ERROR: recovery configuration: ' + str(exc), file=sys.stderr)
        sys.exit(2)
