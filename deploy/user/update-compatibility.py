"""Compatibility rules for verified releases and rendered Compose projects."""

import posixpath
import re


# The signed source archive ties this contract to its built image digests.
SSD_UPDATE_SOURCE_PROTOCOL = 'homecloud-ssd-update-source-v1'
SSD_RELEASE_BASELINE_PROTOCOL = 'homecloud-release-ssd-clean-v1'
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


PREVIEW_ROLE = 'preview-worker'
PREVIEW_TARGET = '/run/homecloud-preview'
PREVIEW_HEALTH = ['CMD', 'node', 'dist/previews/isolated-preview/healthcheck.js']
PREVIEW_TMPFS = '/tmp:rw,noexec,nosuid,nodev,size=33554432,mode=700,uid=1001,gid=65533'


def preview_profile(service, backend_image):
    """Exact decoder authority. Docker's default seccomp stays enabled (no override)."""
    expected = {
        'image': backend_image, 'platform': 'linux/amd64',
        'entrypoint': ['node', 'dist/previews/isolated-preview/worker.js'], 'command': [],
        'user': '1001:65533', 'read_only': True, 'network_mode': 'none',
        'cap_drop': ['ALL'], 'security_opt': ['no-new-privileges:true'],
        'cpus': 1.0, 'mem_limit': 268435456, 'memswap_limit': 268435456, 'pids_limit': 32,
        'tmpfs': [PREVIEW_TMPFS],
        'volumes': [{'type': 'volume', 'source': 'preview_ipc',
                     'target': PREVIEW_TARGET, 'volume': {}}],
        'restart': 'unless-stopped', 'init': True,
        'healthcheck': {'test': PREVIEW_HEALTH},
    }
    actual = dict(service)
    for key in ('mem_limit', 'memswap_limit'):
        if actual.get(key) == '268435456':
            actual[key] = 268435456
    if 'healthcheck' in actual:
        actual['healthcheck'] = {k: v for k, v in actual['healthcheck'].items() if k not in HEALTH_TIMING}
    build = actual.pop('build', None)
    if build is not None:
        require(isinstance(build, dict) and set(build) == {'context', 'dockerfile'}
                and build['context'].endswith('/backend') and build['dockerfile'] == 'Dockerfile',
                'PREVIEW_SANDBOX_CONTRACT_CHANGED')
    # Compose emits logging defaults; logging cannot acquire an external plugin.
    logging = actual.pop('logging', None)
    if logging is not None:
        require(logging.get('driver') == 'json-file'
                and set(logging) <= {'driver', 'options'}
                and set(logging.get('options', {})) <= LOG_ROTATION,
                'PREVIEW_SANDBOX_CONTRACT_CHANGED')
    require(actual == expected, 'PREVIEW_SANDBOX_CONTRACT_CHANGED')


def preview_inspect(item, backend_image):
    """Check effective Docker settings as well as the signed Compose intent."""
    code = 'PREVIEW_EFFECTIVE_SANDBOX_CHANGED'
    config, host = item.get('Config', {}), item.get('HostConfig', {})
    require(config.get('Image') == backend_image and config.get('User') == '1001:65533'
            and config.get('Entrypoint') == ['node', 'dist/previews/isolated-preview/worker.js']
            and config.get('Cmd') in ([], None), code)
    health = config.get('Healthcheck')
    require(type(health) is dict
            and health.get('Test') == PREVIEW_HEALTH
            and health.get('Interval') == 5000000000
            and health.get('Timeout') == 3000000000
            and health.get('Retries') == 5
            and health.get('StartPeriod', 0) == 0
            and not health.get('Disable', False), code)
    permitted = {'PATH', 'HOSTNAME', 'HOME', 'NODE_VERSION', 'YARN_VERSION', 'NODE_ENV', 'LANG'}
    entries = config.get('Env', [])
    require(isinstance(entries, list) and all(isinstance(v, str) and '=' in v for v in entries), code)
    require(all(v.partition('=')[0] in permitted or v == 'UV_USE_IO_URING=0' for v in entries), code)
    expected = {
        'NetworkMode': 'none', 'ReadonlyRootfs': True, 'CapDrop': ['ALL'],
        'SecurityOpt': ['no-new-privileges:true'], 'Memory': 268435456,
        'MemorySwap': 268435456,
        'NanoCpus': 1000000000, 'PidsLimit': 32,
        'PidMode': '', 'IpcMode': 'private', 'CgroupnsMode': 'private',
        'Tmpfs': {'/tmp': PREVIEW_TMPFS.split(':', 1)[1]},
    }
    require(all(host.get(key) == value for key, value in expected.items()), code)
    require(not any(host.get(key) for key in ('CapAdd', 'Privileged', 'Devices',
                                              'Links', 'ExtraHosts', 'VolumesFrom', 'DeviceRequests')),
            code)

    # Compose may represent the named IPC volume in Binds.
    # Exact effective mounts are checked by verify_recovery_mounts.
    binds = host.get('Binds')
    if binds not in (None, []):
        labels = config.get('Labels')
        require(type(labels) is dict, code)
        project = labels.get('com.docker.compose.project')
        require(type(project) is str
                and re.fullmatch(r'[a-z0-9][a-z0-9_-]*', project)
                and labels.get('com.docker.compose.service') == PREVIEW_ROLE, code)
        require(binds == [project + '_preview_ipc:' + PREVIEW_TARGET + ':rw'], code)


def without_preview(project):
    """Validate the new authority before removing only its exact additions."""
    import copy
    clean = copy.deepcopy(project)
    services = clean['services']
    if PREVIEW_ROLE not in services:
        return clean
    worker = services.pop(PREVIEW_ROLE)
    if 'build' in worker:
        require(worker['build'] == services['backend'].get('build'),
                'PREVIEW_SANDBOX_CONTRACT_CHANGED')
    preview_profile(worker, services['backend']['image'])
    volume = clean.get('volumes', {}).pop('preview_ipc', None)
    require(volume == {'name': project['name'] + '_preview_ipc'},
            'PREVIEW_IPC_RESOURCE_CHANGED')
    if not clean['volumes']:
        clean.pop('volumes')
    mounts = services['backend'].get('volumes', [])
    ipc = [dict(m) for m in mounts if m.get('target') == PREVIEW_TARGET]
    for mount in ipc:
        mount.setdefault('volume', {})
    require(ipc == [{'type': 'volume', 'source': 'preview_ipc',
                     'target': PREVIEW_TARGET, 'read_only': True, 'volume': {}}],
            'PREVIEW_IPC_MOUNT_CHANGED')
    services['backend']['volumes'] = [m for m in mounts if m.get('target') != PREVIEW_TARGET]
    dependencies = services['backend'].get('depends_on', {})
    require(dependencies.pop(PREVIEW_ROLE, None) == {
        'condition': 'service_started', 'required': True}, 'PREVIEW_DEPENDENCY_CHANGED')
    if not dependencies:
        services['backend'].pop('depends_on', None)
    return clean


def require_upload_lifecycle_off(project):
    # This candidate function also runs inside older signed workers.
    # Matching ON configurations do not prove backup/rollback compatibility.
    code = 'UPLOAD_SSD_LIFECYCLE_NOT_QUALIFIED'
    for role, service in project.get('services', {}).items():
        environment = service.get('environment', {})
        upload = {k: v for k, v in environment.items()
                  if k.startswith('UPLOAD_SSD_')}
        allowed = ({'UPLOAD_SSD_ENABLED': 'false',
                    'UPLOAD_SSD_RECOVERY_MODE': 'manual'}
                   if role == 'backend' else {})
        require(all(k in allowed and allowed[k] == v
                    for k, v in upload.items()), code)
        for mount in service.get('volumes', []):
            target = mount.get('target', '')
            source = mount.get('source', '')
            reserved = ('/ssd', '/run/homecloud/startup-upload.gate')
            require(not any(target == path or target.startswith(path + '/')
                            for path in reserved), code)
            require(source not in ('/etc/homecloud/startup-upload.gate',
                                   '/etc/homecloud/upload-ssd.compose.json'), code)


def without_qualified_upload(project, expected):
    """Remove only proven local SSD additions for read-only comparison.

    expected is the backend fragment from the worker's verified local override.
    This is not permission to start, back up, or recover an ON deployment.
    """
    import copy
    code = 'UPLOAD_SSD_COMPOSE_CONTRACT_CHANGED'
    require(type(expected) is dict and set(expected) == {'environment', 'volumes'}, code)
    env = expected['environment']
    require(type(env) is dict and set(env) == {
        'UPLOAD_SSD_ENABLED', 'UPLOAD_SSD_RECOVERY_MODE', 'UPLOAD_SSD_PATH',
        'UPLOAD_SSD_MOUNT_SOURCE', 'UPLOAD_SSD_MOUNT_ROOT', 'UPLOAD_SSD_FS_TYPE',
    } and env['UPLOAD_SSD_ENABLED'] == 'true'
        and env['UPLOAD_SSD_RECOVERY_MODE'] == 'manual'
        and env['UPLOAD_SSD_PATH'] == '/ssd'
        and env['UPLOAD_SSD_MOUNT_ROOT'] == '/homecloud-upload'
        and isinstance(env['UPLOAD_SSD_MOUNT_SOURCE'], str)
        and re.fullmatch(r'/dev/[A-Za-z0-9_-]+', env['UPLOAD_SSD_MOUNT_SOURCE'])
        and env['UPLOAD_SSD_FS_TYPE'] in ('ext4', 'xfs'), code)
    mounts = expected['volumes']
    require(type(mounts) is list and len(mounts) == 2
            and all(type(m) is dict for m in mounts), code)
    by_target = {m.get('target'): m for m in mounts}
    gate = '/run/homecloud/startup-upload.gate'
    require(set(by_target) == {'/ssd', gate}, code)
    source = by_target['/ssd'].get('source')
    require(isinstance(source, str) and source.startswith('/')
            and posixpath.normpath(source) == source
            and not source.startswith('//')
            and source.endswith('/homecloud-upload')
            and source != '/homecloud-upload', code)
    for target, origin, readonly in (
        ('/ssd', source, False),
        (gate, '/etc/homecloud/startup-upload.gate', True),
    ):
        require(by_target[target] == {'type': 'bind', 'source': origin,
                'target': target, 'read_only': readonly,
                'bind': {'create_host_path': False}}, code)

    def overlaps(a, b):
        a, b = posixpath.normpath(a), posixpath.normpath(b)
        return a == b or a.startswith(b.rstrip('/') + '/') or b.startswith(a.rstrip('/') + '/')

    clean = copy.deepcopy(project)
    services = clean.get('services')
    require(type(services) is dict and 'backend' in services, code)
    protected = (posixpath.dirname(source), '/etc/homecloud/startup-upload.gate',
                 '/etc/homecloud/upload-ssd.compose.json')
    for role, service in services.items():
        actual_env = service.get('environment', {})
        require(type(actual_env) is dict and all(isinstance(k, str) for k in actual_env), code)
        require({k: v for k, v in actual_env.items() if k.startswith('UPLOAD_SSD_')}
                == (env if role == 'backend' else {}), code)
        require(not service.get('volumes_from'), code)
        remaining, found = [], set()
        for mount in service.get('volumes', []):
            target = mount.get('target')
            require(isinstance(target, str) and target.startswith('/')
                    and posixpath.normpath(target) == target, code)
            if role == 'backend' and target in by_target:
                actual = dict(mount)
                actual.setdefault('read_only', False)
                require(target not in found and actual == by_target[target], code)
                found.add(target)
                continue
            require(not any(overlaps(target, path) for path in by_target), code)
            if mount.get('type') == 'bind':
                origin = mount.get('source')
                require(isinstance(origin, str) and origin.startswith('/')
                        and not any(overlaps(origin, path) for path in protected), code)
            remaining.append(mount)
        if role == 'backend':
            require(found == set(by_target), code)
            service['environment'] = {k: v for k, v in actual_env.items()
                                      if not k.startswith('UPLOAD_SSD_')}
            service['environment'].update(UPLOAD_SSD_ENABLED='false',
                                          UPLOAD_SSD_RECOVERY_MODE='manual')
            service['volumes'] = remaining
    return clean


def without_qualified_append_external(project, external_backend, append_writer):
    """Strip the exact signed v3 paired projection and auxiliary worker only."""
    import copy
    import json
    import hashlib
    code='NFS_APPEND_COMPOSE_CONTRACT_CHANGED'
    role='nfs-append-writer'
    reader_key='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES'
    writer_key='HOMECLOUD_NFS_APPEND_WRITER_SOURCES'
    enable_key='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_UPLOAD_ENABLED'
    capture_reader_key='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES'
    capture_writer_key='HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES'
    require(type(project) is dict and type(external_backend) is dict
            and set(external_backend)=={'environment','volumes'} and type(append_writer) is dict,code)
    env=external_backend['environment'];require(type(env) is dict,code)
    raw=env.get(reader_key)
    require(type(raw) is str and 0<len(raw)<=16384 and env.get(enable_key)=='1',code)
    try:
        sources=json.loads(raw)
    except (ValueError,RecursionError):raise Incompatible(code) from None
    require(type(sources) is list and len(sources)==1 and type(sources[0]) is dict
            and json.dumps(sources,sort_keys=True,separators=(',',':'),ensure_ascii=True)==raw,code)
    source=sources[0];key=source.get('key')
    require(type(key) is str and re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}',key)
            and source.get('version')==3 and source.get('kind')=='nfs4-appendonly',code)
    def bind(src,target,ro):return {'type':'bind','source':src,'target':target,'read_only':ro,'bind':{'create_host_path':False}}
    ipc='/run/homecloud-nfs-append';host_ipc=ipc+'/transport'
    read_mounts=[bind('/mnt/homecloud-external-append-read/'+key,'/external-libraries-append/'+key,True),bind(host_ipc,ipc,True)]
    write_mounts=[bind('/mnt/homecloud-external-rw/'+key,'/external-libraries-rw/'+key,False),bind(host_ipc,ipc,False)]
    expected={'image':'${RELEASE_BACKEND_IMAGE}','entrypoint':['/usr/local/bin/node','/app/dist/external-libraries/nfs-append/nfs-append-writer-entry.js'],
              'command':[],'user':'1001:65533','network_mode':'none','read_only':True,'cap_drop':['ALL'],'security_opt':['no-new-privileges:true'],
              'restart':'unless-stopped','platform':'linux/amd64','init':True,'cpus':1.0,'mem_limit':'256m','memswap_limit':'256m','pids_limit':32,
              'healthcheck':{'test':['CMD','/usr/local/bin/node','/app/dist/external-libraries/nfs-append/nfs-append-writer-health.js'],'interval':'5s','timeout':'3s','retries':5},
              'environment':{writer_key:raw},'volumes':write_mounts}
    # New capture data is optional and MUST be the canonical descriptor of
    # this very paired v3 source in both roles; no independent boolean flag.
    capture_raw=env.get(capture_reader_key)
    if capture_reader_key in env:
        fields=('version','kind','key','server','exportPath','filesystemRoot','minor','security',
                'rootHandleSha256','markerHandleSha256','markerSha256','stagingHandleSha256','uploadDirectory','uploadHandleSha256')
        handles=('rootHandleSha256','markerHandleSha256','markerSha256','stagingHandleSha256','uploadHandleSha256')
        require(set(source)==set(fields) and all(type(source[k]) is str and re.fullmatch(r'[a-f0-9]{64}',source[k]) for k in handles),code)
        identity='nfs-append-v1:'+hashlib.sha256(json.dumps(['nfs-append-v1']+[source[k] for k in fields]+['.homecloud-nfs-staging',1001,65533],separators=(',',':'),ensure_ascii=False).encode('utf-8')).hexdigest()
        descriptor={'protocol':'append-resumable-v1','sourceIdentity':identity,**{k:source[k] for k in handles}}
        require(capture_raw==json.dumps([descriptor],sort_keys=True,separators=(',',':'),ensure_ascii=True),code)
        expected['environment'][capture_writer_key]=capture_raw
    require(append_writer==expected and type(external_backend['volumes']) is list
            and all(external_backend['volumes'].count(m)==1 for m in read_mounts),code)
    clean=copy.deepcopy(project);services=clean.get('services')
    require(type(services) is dict and type(services.get('backend')) is dict and type(services.get(role)) is dict,code)
    actual=services.pop(role);backend=services['backend']
    expected['image']=backend.get('image');require(type(expected['image']) is str and IMAGE.fullmatch(expected['image']),code)
    for field in ('mem_limit','memswap_limit'):
        require(actual.get(field) in ('268435456',268435456),code)
        actual[field]=268435456;expected[field]=268435456
    require(type(actual.get('volumes')) is list and all(type(m) is dict for m in actual['volumes']),code)
    for m in actual['volumes']:m.setdefault('read_only',False)
    require(actual==expected,code)
    actual_env=backend.get('environment');actual_mounts=backend.get('volumes')
    require(type(actual_env) is dict and actual_env.get(reader_key)==raw and actual_env.get(enable_key)=='1'
            and type(actual_mounts) is list and all(actual_mounts.count(m)==1 for m in read_mounts),code)
    if capture_reader_key in env:
        require(actual_env.get(capture_reader_key)==capture_raw,code);del actual_env[capture_reader_key]
    del actual_env[reader_key];del actual_env[enable_key];backend['volumes']=[m for m in actual_mounts if m not in read_mounts]
    legacy_env={k:v for k,v in env.items() if k not in (reader_key,enable_key,capture_reader_key)}
    legacy_volumes=[m for m in external_backend['volumes'] if m not in read_mounts]
    if legacy_env=={'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[]','HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':''} and not legacy_volumes:
        require(all(actual_env.get(k)==v for k,v in legacy_env.items()),code)
        for k in legacy_env:del actual_env[k]
        legacy=None
    else:legacy={'environment':legacy_env,'volumes':legacy_volumes}
    # Old verifier still validates every local/v2 bind. New protected roots in
    # it deny any extra v3 bind/env in any role, including unconfigured hosts.
    return without_qualified_external(clean,legacy)


def without_qualified_external(project, external_backend):
    """Strip exactly the external backend projection qualified by the host planner."""
    import copy
    import json

    code = 'EXTERNAL_LIBRARY_COMPOSE_CONTRACT_CHANGED'
    read_root, write_root, registry = '/external-libraries', '/external-deposits', '/external-link-registry'
    host_root, host_registry = '/mnt/homecloud-external', '/mnt/homecloud-guest-registry'
    source_key = 'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES'
    writer_key = 'HOMECLOUD_EXTERNAL_LIBRARY_WRITERS'
    registry_key = 'HOMECLOUD_EXTERNAL_LINK_REGISTRY'
    nfs_key = 'HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES'
    key_pattern = re.compile(r'[a-z0-9][a-z0-9-]{0,62}')

    def external_env(key):
        return key.startswith(('HOMECLOUD_EXTERNAL_LIBRARY_', 'HOMECLOUD_EXTERNAL_LINK_')) or key in ('HOMECLOUD_NFS_APPEND_WRITER_SOURCES','HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES')

    def mount(origin, target, readonly):
        return {'type': 'bind', 'source': origin, 'target': target,
                'read_only': readonly, 'bind': {'create_host_path': False}}

    def canonical(path):
        return (type(path) is str and path.startswith('/') and not path.startswith('//')
                and posixpath.normpath(path) == path and '\0' not in path)

    def overlaps(a, b):
        return a == b or a.startswith(b.rstrip('/') + '/') or b.startswith(a.rstrip('/') + '/')

    def index_mounts(mounts):
        require(type(mounts) is list, code)
        by_target = {}
        for entry in mounts:
            require(type(entry) is dict, code)
            target = entry.get('target')
            require(canonical(target) and target not in by_target, code)
            by_target[target] = entry
        return by_target

    env, targets = {}, {}
    if external_backend is not None:
        require(type(external_backend) is dict
                and set(external_backend) == {'environment', 'volumes'}, code)
        env = external_backend['environment']
        require(type(env) is dict and set(env) in (
            {source_key, writer_key}, {source_key, writer_key, registry_key},
            {source_key, writer_key, nfs_key}, {source_key, writer_key, registry_key, nfs_key})
            and all(type(value) is str and len(value) <= 16 * 1024 for value in env.values()), code)
        try:
            sources = json.loads(env[source_key])
        except (ValueError, RecursionError):
            raise Incompatible(code) from None
        require(type(sources) is list and (0 if nfs_key in env else 1) <= len(sources) <= 16, code)
        keys = set()
        for source in sources:
            require(type(source) is dict, code)
            key = source.get('key')
            require(type(key) is str and key_pattern.fullmatch(key) and key not in keys
                    and source.get('root') == read_root + '/' + key, code)
            keys.add(key)
            target = read_root + '/' + key
            targets[target] = mount(host_root + '/' + key, target, True)
        local_keys = set(keys)
        if nfs_key in env:
            import ipaddress
            nfs_fields = {'version','kind','key','server','exportPath','filesystemRoot',
                          'minor','security','rootHandleSha256','markerSha256'}
            def unique_object(pairs):
                result = {}
                for name, value in pairs:
                    require(name not in result, code)
                    result[name] = value
                return result
            def nfs_path(value):
                return (type(value) is str and len(value) <= 255
                        and re.fullmatch(r'/(?:[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*)?',value)
                        and not any(part in ('.','..') for part in value.split('/')))
            try:
                network_sources = json.loads(env[nfs_key],object_pairs_hook=unique_object)
            except (ValueError, RecursionError):
                raise Incompatible(code) from None
            require(type(network_sources) is list and 1 <= len(network_sources)
                    and len(network_sources)+len(local_keys) <= 16, code)
            nfs_keys = []
            prior = []
            for source in network_sources:
                require(type(source) is dict and set(source) == nfs_fields
                        and type(source['version']) is int and source['version'] == 2
                        and source['kind'] == 'nfs4-readonly' and type(source['minor']) is int and source['minor'] == 2
                        and source['security'] == 'sys' and type(source['key']) is str
                        and key_pattern.fullmatch(source['key']) and source['key'] not in keys
                        and type(source['server']) is str and nfs_path(source['exportPath'])
                        and nfs_path(source['filesystemRoot'])
                        and all(type(source[field]) is str and re.fullmatch(r'[a-f0-9]{64}',source[field])
                                for field in ('rootHandleSha256','markerSha256')), code)
                try:
                    address = ipaddress.IPv4Address(source['server'])
                except ipaddress.AddressValueError:
                    raise Incompatible(code) from None
                require(str(address) == source['server'] and address.packed[0] not in (0,127) and address.packed[0] < 224, code)
                for previous in prior:
                    require(source['markerSha256'] != previous['markerSha256'] and
                            (source['server'] != previous['server'] or
                             (not overlaps(source['exportPath'],previous['exportPath'])
                              and source['rootHandleSha256'] != previous['rootHandleSha256'])),code)
                prior.append(source)
                key = source['key']
                keys.add(key);nfs_keys.append(key)
                # Bind exactly the local root-owned wrapper, not arbitrary
                # network source/export or the writable delivery namespace.
                target = read_root + '/' + key
                targets[target] = mount(host_root + '/' + key,target,True)
            require(nfs_keys == sorted(nfs_keys),code)
        writers = env[writer_key].split(',') if env[writer_key] else []
        require(len(writers) == len(set(writers)) and set(writers) <= local_keys, code)
        for key in writers:
            target = write_root + '/' + key
            targets[target] = mount(host_root + '/' + key, target, False)
        if registry_key in env:
            require(bool(env[registry_key]) and bool(local_keys), code)
            targets[registry] = mount(host_registry, registry, False)
        planned = index_mounts(external_backend['volumes'])
        require(planned == targets and all(
            type(item.get('read_only')) is bool
            and item['bind']['create_host_path'] is False for item in planned.values()), code)

    require(type(project) is dict, code)
    clean = copy.deepcopy(project) if external_backend is not None else project
    services = clean.get('services')
    require(type(services) is dict and 'backend' in services and 'nfs-append-writer' not in services, code)
    for role, service in services.items():
        require(type(service) is dict and not service.get('volumes_from'), code)
        actual_env = service.get('environment', {})
        require(type(actual_env) is dict and all(type(k) is str for k in actual_env), code)
        require({k: v for k, v in actual_env.items() if external_env(k)}
                == (env if role == 'backend' else {}), code)
        found, remaining = set(), []
        for target, entry in index_mounts(service.get('volumes', [])).items():
            if role == 'backend' and target in targets:
                actual = dict(entry)
                actual.setdefault('read_only', False)
                require(actual == targets[target] and type(actual['read_only']) is bool
                        and actual['bind']['create_host_path'] is False, code)
                found.add(target)
                continue
            require(not any(overlaps(target, root) for root in (read_root, write_root, registry,'/external-libraries-rw','/external-libraries-append','/run/homecloud-nfs-append')), code)
            if entry.get('type') == 'bind':
                origin = entry.get('source')
                require(type(origin) is str and origin.startswith('/') and '\0' not in origin, code)
                # Existing signed marker binds can contain '..' in the rendered source.
                normalized = posixpath.normpath('/' + origin.lstrip('/'))
                require(not any(overlaps(normalized, root)
                                for root in (host_root, host_registry,'/mnt/homecloud-external-rw','/mnt/homecloud-external-append-read','/run/homecloud-nfs-append')), code)
            remaining.append(entry)
        if role == 'backend':
            require(found == set(targets), code)
            if external_backend is not None:
                service['environment'] = {k: v for k, v in actual_env.items() if not external_env(k)}
                if remaining:
                    service['volumes'] = remaining
                else:
                    service.pop('volumes', None)
    return clean


def check_upload_compose(installed, candidate, *, upload_backend, **options):
    """Compare SSD ON renderings without opening the operational admission API."""
    return check_compose(without_qualified_upload(installed, upload_backend),
                         without_qualified_upload(candidate, upload_backend), **options)


def check_compose(
    installed, candidate, *, installed_root, candidate_root,
    installed_lock, candidate_lock, share_policy_verified=False,
    share_policy_transition=None,
    bound_rollback_admission=False, preview_transition_supported=False,
):
    """Admit the existing project and security contract with a new signed payload.

    The caller verifies the artifact signatures and source bytes, then uses
    --no-build. Absolute bind mounts and runtime security settings stay bound
    to the qualified installed project. Read-only signed program/config files
    retain their container targets when the deployment source moves.
    """
    require_upload_lifecycle_off(installed)
    require_upload_lifecycle_off(candidate)
    next_preview = PREVIEW_ROLE in candidate.get('services', {})
    preview = any(PREVIEW_ROLE in p.get('services', {}) for p in (installed, candidate))
    if preview:
        # Old signed callers omit this capability and must never activate the topology.
        require(preview_transition_supported is True, 'PREVIEW_TRANSITION_WORKER_REQUIRED')
        for project in (installed, candidate):
            require(set(project.get('services', {})) in (set(ROLES), set(ROLES) | {PREVIEW_ROLE}),
                    'COMPOSE_PROJECT_MISMATCH')
        installed, candidate = without_preview(installed), without_preview(candidate)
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
    if next_preview:
        refs[PREVIEW_ROLE] = refs['backend']
    return refs


def check_postgres_compatibility(data_major, installed_version, candidate_version):
    """Compare a PGDATA marker with observed qualified PostgreSQL binaries."""
    installed = PG_VERSION.fullmatch(installed_version.strip())
    candidate = PG_VERSION.fullmatch(candidate_version.strip())
    require(installed is not None and candidate is not None
            and installed[1] == candidate[1] == data_major.strip()
            and int(candidate[2]) >= int(installed[2]), 'POSTGRES_VERSION_INCOMPATIBLE')
