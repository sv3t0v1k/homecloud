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
import errno
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import selectors
import inspect
import urllib.request
import urllib.error
import ssl
from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone, timedelta
from typing import Callable, NamedTuple, Optional

CONFIG_PATH = Path('/etc/homecloud/update-worker.json')
PUBLIC_KEY_PATH = Path('/etc/homecloud/release-public.b64')
TOKEN_PATH = Path('/etc/homecloud/github-token')
WORKER_PATH = Path('/usr/local/sbin/homecloud-user-update')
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
REASON_CODES = frozenset({
    'DISCOVERY_UNAVAILABLE', 'CATALOG_INVALID', 'CANDIDATE_CHANGED',
    'DEPLOYMENT_INTEGRITY', 'INCOMPATIBLE_DEPLOYMENT',
    'INCOMPATIBLE_MIGRATIONS', 'BACKUP_FAILED', 'HEALTH_CHECK_FAILED',
    'RECOVERY_REQUIRED', 'UPDATE_FAILED',
    'INSUFFICIENT_DISK_SPACE', 'RESOURCE_CHECK_FAILED',
    'RESOURCE_TIME_BUDGET_EXCEEDED', 'SSD_UPLOADS_BUSY', 'SSD_DRAIN_UNAVAILABLE',
})
STALE_MINUTES = 30
# One busy attempt must outlast the systemd start-limit interval.
INSTALL_LOCK_WAIT_SECONDS = 65
INSTALL_LOCK_RETRY_SECONDS = 2
SHARE_POLICY_KEYS = (
    'SHARE_MIME_POLICY', 'ALLOWED_SHARE_MIME_TYPES',
    'MAX_SHARE_SIZE', 'MAX_PUBLIC_ARCHIVE_BYTES',
)
SHARE_POLICY_LABEL = 'io.homecloud.share-policy'
MAX_BODY = 2 * 1024 * 1024
ASSET_HOSTS = ('release-assets.githubusercontent.com', 'objects.githubusercontent.com')
REPOSITORY = 'sv3t0v1k/homecloud'
RELEASE_ASSETS = 'https://github.com/' + REPOSITORY + '/releases/download/'
CATALOG_ASSETS = {
    channel: 'https://raw.githubusercontent.com/' + REPOSITORY
    + '/homecloud-update-catalog/' + channel + '.json'
    for channel in ('release', 'test')
}
UPGRADE_PATHS = (
    'deploy/user/release-catalog.py', 'deploy/user/update-compatibility.py',
    'deploy/user/update-backup.py', 'deploy/user/update-db-checkpoint.py',
)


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


class BoundRollbackRefusal(Refusal):
    """Mandatory rollback evidence is unavailable or inconsistent."""


class RecoveryRequired(Exception):
    """Post-mutation failure: manual operator review is required."""


class Deps:
    """Injectable side effects; tests replace them, production uses real ones."""

    def run(self, args, **kwargs):
        return subprocess.run(args, capture_output=True, timeout=kwargs.get('timeout', 600),
                              env=kwargs.get('env'), check=False,
                              **({'input': kwargs['input']} if 'input' in kwargs else {}))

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


def publish_status(identity, status, phase, deps, reason_code=None):
    value = {'format': STATUS_FORMAT, 'status': status, 'manifestSha256': identity,
             'phase': phase, 'updatedAt': deps.now().isoformat()}
    if reason_code is not None:
        require(reason_code in REASON_CODES, 'invalid update reason code')
        value['reasonCode'] = reason_code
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


# Status remains the existing v1 schema. This closed allowlist is for
# observational phase updates only, not for granting or recovering admission.
UPDATE_PROGRESS_PHASES = frozenset({
    'VERIFY_IMAGES', 'CHECK_COMPATIBILITY', 'PREPARE_RESOURCES', 'DRAIN_UPLOADS',
    'BACKUP', 'VERIFY_BACKUP', 'APPLY_DEPLOYMENT', 'START_DATABASE', 'START_SERVICES',
    'START_PREVIEW_WORKER', 'START_BACKEND', 'START_FRONTEND', 'VERIFY_APPLICATION',
    'START_INGRESS', 'VERIFY_HEALTH', 'COMMIT_STATE',
})
UPDATE_TIMING_STAGES = UPDATE_PROGRESS_PHASES | {
    'FETCH_MANIFEST', 'STAGE_DEPLOYMENT', 'PULL_IMAGE', 'CHECKPOINT_HASH',
    'PUBLIC_CLOSE', 'PUBLIC_READY', 'FINALIZE', 'RESTORE_PROBE', 'SSD_FORWARD_DATABASE',
    'SSD_FORWARD_APPLICATION', 'SSD_FORWARD_INGRESS',
}


@contextmanager
def timed_update_stage(stage, *, bytes_count=None):
    """Fixed-label monotonic measurements, never recovery or content authority."""
    require(stage in UPDATE_TIMING_STAGES, 'unknown update timing stage')
    require(bytes_count is None or (type(bytes_count) is int and bytes_count >= 0),
            'invalid update timing bytes')
    started = time.monotonic_ns()
    succeeded = False
    try:
        yield
        succeeded = True
    finally:
        elapsed = max(0, (time.monotonic_ns() - started) // 1_000_000)
        suffix = ' bytes=' + str(bytes_count) if succeeded and bytes_count is not None else ''
        try:
            print('UPDATE_TIMING stage={} result={} elapsed_ms={}{}'.format(
                stage, 'ok' if succeeded else 'failed', elapsed, suffix), file=sys.stderr)
        except (OSError, ValueError):
            # Telemetry cannot hide the original error or interrupt recovery.
            pass


def report_update_phase(identity, deps, phase):
    """Advance only a matching running receipt, not a recovery/terminal state."""
    require(phase in UPDATE_PROGRESS_PHASES, 'unknown update progress phase')
    try:
        current = read_json_root(BASE_DIR / 'status' / 'current.json', 0o640, GID, 4096)
        if (set(current) != {'format', 'status', 'manifestSha256', 'phase', 'updatedAt'}
                or current['format'] != STATUS_FORMAT or current['status'] != 'RUNNING'
                or type(identity) is not str or not HASH.fullmatch(identity)
                or current['manifestSha256'] != identity
                or type(current['phase']) is not str or not 0 < len(current['phase']) <= 64
                or type(current['updatedAt']) is not str or not 0 < len(current['updatedAt']) <= 64
                or datetime.fromisoformat(current['updatedAt']).utcoffset() is None):
            return False
        if current['phase'] != phase:
            publish_status(identity, 'RUNNING', phase, deps)
        return True
    except (OSError, Refusal, ValueError):
        # Observability must not manufacture a running receipt or turn a
        # successful service operation into a new mutation/recovery boundary.
        try:
            print('UPDATE_PROGRESS_UNAVAILABLE ' + phase, file=sys.stderr)
        except (OSError, ValueError):
            pass
        return False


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


def read_upload_config_bytes(path, mode, limit, *, checkpoint_operation=None):
    """Bounded private file read, with stable pathname and descriptor identity."""
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode), 'unsafe upload config file')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and os.path.samestat(before, info)
                and (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode))
                    == (ROOT_UID, ROOT_GID, mode)
                and info.st_nlink == 1 and 0 < info.st_size <= limit,
                'unsafe upload config file')
        if checkpoint_operation is not None:
            require(path.name == 'maintenance.inhibit' and mode == 0o600 and limit == 128
                    and type(checkpoint_operation) is str and HASH.fullmatch(checkpoint_operation),
                    'invalid SSD checkpoint marker operation')
            name = 'user.homecloud.update-operation'
            try:
                require(os.listxattr(fd) == [name], 'unsafe SSD checkpoint marker attributes')
                owner = os.getxattr(fd, name)
            except (OSError, AttributeError):
                raise Refusal('SSD checkpoint marker ownership unavailable') from None
            require(owner == checkpoint_operation.encode('ascii'),
                    'SSD checkpoint marker belongs to another operation')
        elif hasattr(os, 'listxattr'):
            require(not os.listxattr(fd), 'unsafe upload config attributes')
        raw = stream.read(limit + 1)
        after = os.fstat(stream.fileno())
        visible = path.lstat()
        def identity(meta):
            return (meta.st_dev, meta.st_ino, meta.st_mode, meta.st_uid,
                    meta.st_gid, meta.st_nlink, meta.st_size,
                    meta.st_mtime_ns, meta.st_ctime_ns)
        require(len(raw) == info.st_size and identity(info) == identity(after)
                == identity(visible), 'upload config changed during read')
        return raw


def unique_upload_json(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, 'duplicate upload inventory key')
        result[key] = value
    return result


def read_upload_lifecycle_inventory():
    root = CONFIG_PATH.parent
    verify_deployment_parents(root)
    verify_deployment_directory(root, evidence=True)
    info = root.lstat()
    require(info.st_gid == ROOT_GID, 'unsafe upload configuration directory group')
    try:
        raw = read_upload_config_bytes(root / 'host-disks.json', 0o600, 65536)
        inventory = json.loads(raw, object_pairs_hook=unique_upload_json)
    except (OSError, ValueError, TypeError) as error:
        raise Refusal('upload lifecycle inventory unavailable') from error
    require(type(inventory) is dict and
            all(type(inventory.get(role)) is dict and inventory[role]
                for role in ('ssd', 'hdd')),
            'invalid upload lifecycle inventory')
    return root, inventory, raw


def read_upload_lifecycle_contract(config=None, verified_lock=None):
    """Read local SSD configuration without admitting an update or probing disks.

    ON requires an already signature-verified deployment lock from the caller.
    Only the signed preflight renderer defines the ON artifact byte contract.
    The returned hashes are local evidence, never signed source-file identities.
    """
    root, inventory, raw = read_upload_lifecycle_inventory()
    result = {'mode': 'off', 'inventory_sha256': hashlib.sha256(raw).hexdigest(),
              'override': None, 'override_sha256': None, 'gate_sha256': None}
    override_path = root / 'upload-ssd.compose.json'
    gate_path = root / 'startup-upload.gate'
    if 'upload' not in inventory:
        for path in (override_path, gate_path):
            try:
                path.lstat()
            except FileNotFoundError:
                continue
            raise Refusal('SSD OFF: unexpected upload artifact')
        return result

    require(config is not None and verified_lock is not None,
            'SSD ON: update/recovery lifecycle is not qualified')
    require(config.get('runtime_env') == str(root / 'runtime.env'),
            'SSD ON: unexpected runtime authority')
    preflight = load_signed_module(config, verified_lock, 'preflight.py',
                                   directory='deploy/linux')
    require(callable(preflight.get('upload_contract'))
            and isinstance(preflight.get('Refusal'), type),
            'SSD ON: signed preflight lacks upload contract')
    try:
        backend, gate = preflight['upload_contract'](inventory)
        expected = (json.dumps({'services': {'backend': backend}}, indent=2)
                    + '\n').encode('utf-8')
        gate_expected = gate.encode('ascii')
        override_raw = read_upload_config_bytes(override_path, 0o600, 16384)
        gate_raw = read_upload_config_bytes(gate_path, 0o644, 16384)
        require(override_raw == expected and gate_raw == gate_expected,
                'SSD ON: local artifacts differ from signed inventory contract')
        require(read_upload_config_bytes(root / 'host-disks.json', 0o600, 65536) == raw,
                'SSD ON: inventory changed during admission')
    except (preflight['Refusal'], OSError, ValueError, KeyError, TypeError) as error:
        raise Refusal('SSD ON: invalid upload lifecycle artifacts') from error
    return {**result, 'mode': 'on', 'override': str(override_path),
            'override_sha256': hashlib.sha256(override_raw).hexdigest(),
            'gate_sha256': hashlib.sha256(gate_raw).hexdigest()}


def assert_upload_lifecycle_off():
    """Temporary barrier; ON is not admitted by any operational entry point."""
    require(read_upload_lifecycle_contract()['mode'] == 'off',
            'SSD ON: update/recovery lifecycle is not qualified')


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
    return config


def load_legacy_token():
    if TOKEN_PATH.exists() and not TOKEN_PATH.is_symlink():
        info = TOKEN_PATH.stat()
        require(info.st_uid == ROOT_UID and stat.S_IMODE(info.st_mode) == 0o600,
                'unsafe github token file')
        token = TOKEN_PATH.read_text().strip()
        require(len(token) <= 256 and '\n' not in token, 'invalid github token file')
        return token
    return ''


def read_request(channel='release'):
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
            item['format'] == REQUEST_FORMAT and item['channel'] == channel and
            type(item['manifestSha256']) is str and HASH.fullmatch(item['manifestSha256']),
            'invalid release request')
    return item['manifestSha256']


NAS_ENROLLMENT_FORMAT = 'homecloud-nas-enrollment-v1'
NAS_ENROLLMENT_STATUS_FORMAT = 'homecloud-nas-enrollment-status-v1'
NAS_ENROLLMENT_STATES = frozenset({'disabled','idle','queued','probing','verified','activating',
                                  'connected','failed','manual-recovery-required'})
NAS_ENROLLMENT_REASONS = frozenset({'POLICY_DISABLED','ADDRESS_NOT_ALLOWED','INVALID_SOURCE',
    'SOURCE_CONFLICT','MOUNT_FAILED','IDENTITY_MISMATCH','UPLOADS_BUSY','HOST_BUSY','PROBE_TIMEOUT',
    'ACTIVATION_FAILED','RECOVERY_REQUIRED','STALE_RECEIPT','PROBE_FAILED','CANCELLED',
    'NETWORK_UNREACHABLE','NAS_PREPARATION_REQUIRED','UNAVAILABLE'})


def nas_inbox_identity(info):
    return (info.st_dev,info.st_ino,info.st_mode,info.st_uid,info.st_gid,
            info.st_size,info.st_mtime_ns)


def read_nas_inbox():
    """Recognize only the typed NAS request; never relax ordinary update validation."""
    path = BASE_DIR/'inbox'/'request.json'
    try:
        descriptor=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    try:
        info=os.fstat(descriptor)
        require(stat.S_ISREG(info.st_mode) and info.st_uid==BACKEND_UID and info.st_gid==GID
                and stat.S_IMODE(info.st_mode)==0o600 and 1<=info.st_nlink<=2
                and 0<info.st_size<=4096,'unsafe shared NAS inbox request')
        identity=nas_inbox_identity(info);raw=os.read(descriptor,4097)
        after=os.fstat(descriptor);visible=path.lstat()
        require(len(raw)==info.st_size and 1<=after.st_nlink<=2 and 1<=visible.st_nlink<=2
                and nas_inbox_identity(after)==identity and nas_inbox_identity(visible)==identity,
                'shared NAS inbox request changed')
        try: item=json.loads(raw,object_pairs_hook=unique_upload_json)
        except (ValueError,TypeError,UnicodeError,RecursionError): return None
        if type(item) is not dict or item.get('format')!=NAS_ENROLLMENT_FORMAT:return None
        return raw,identity
    finally:os.close(descriptor)


def consume_nas_inbox(raw, identity):
    # The caller has persisted its root-owned operation state first. No
    # authorization comes from the writable inbox after this recheck.
    require(read_nas_inbox()==(raw,identity),'NAS inbox request changed before consumption')
    path=BASE_DIR/'inbox'/'request.json';path.unlink();fsync_dir(path.parent)


def read_nas_policy(preflight):
    root=CONFIG_PATH.parent;verify_deployment_parents(root);verify_deployment_directory(root,evidence=True)
    path=root/'nas-enrollment-policy.json'
    if not _nfs_profile_present(path):return None,frozenset()
    raw=read_upload_config_bytes(path,0o600,4096)
    try: allowed=preflight['parse_nas_enrollment_policy'](raw)
    except (ValueError,TypeError,KeyError) as error:raise Refusal('invalid NAS operator policy') from error
    require(type(allowed) is frozenset and 1<=len(allowed)<=16,'invalid NAS operator approvals')
    return raw,allowed


def nas_authorities():
    root=CONFIG_PATH.parent
    return {'local':_nfs_read_optional(root/EXTERNAL_PROFILE_NAME,16384),
            'nfs':_nfs_read_optional(root/EXTERNAL_NFS_PROFILE_NAME,16384),
            'append':_nfs_read_optional(root/EXTERNAL_NFS_APPEND_PROFILE_NAME,16384),
            'overlay':_nfs_read_optional(root/EXTERNAL_OVERLAY_NAME,32768)}


def nas_private_directory():
    root=CONFIG_PATH.parent;verify_deployment_parents(root);verify_deployment_directory(root,evidence=True)
    directory=root/'nas-enrollment';directory.mkdir(mode=0o700,exist_ok=True)
    verify_deployment_directory(directory,evidence=True)
    require(directory.lstat().st_gid==ROOT_GID,'invalid NAS private directory group')
    fsync_dir(root)
    return directory


def nas_pending_state():
    return CONFIG_PATH.parent/'nas-enrollment'/'pending.json'


def nas_pending_activation():
    return CONFIG_PATH.parent/'maintenance'/'nas-enrollment.pending.json'


def nas_write_state(state):
    directory=nas_private_directory()
    raw=(canonical(state)+'\n').encode('ascii')
    require(0<len(raw)<=65536,'NAS enrollment state too large')
    write_private_file(directory/'pending.json',raw,gid=ROOT_GID)


def nas_read_state():
    path=nas_pending_state()
    if not _nfs_profile_present(path):return None
    verify_deployment_parents(path);verify_deployment_directory(path.parent,evidence=True)
    return json.loads(read_upload_config_bytes(path,0o600,65536),object_pairs_hook=unique_upload_json)


def nas_systemctl(*args, timeout=30):
    """Fixed systemd operations in the host manager (not mount in this namespace)."""
    result=subprocess.run(['/usr/bin/systemctl',*args],stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=timeout,
                          env={'PATH':'/usr/bin:/usr/sbin:/bin:/sbin','LANG':'C'},check=False)
    require(result.returncode==0 and len(result.stdout)<=8192,'NAS host unit operation refused')
    return result.stdout.decode('utf-8','strict').strip()


def nas_unit_fragment(name):
    raw=nas_systemctl('show','--property=FragmentPath','--property=LoadState',name)
    properties={}
    for line in raw.splitlines():
        key,sep,value=line.partition('=')
        require(sep and key in ('FragmentPath','LoadState') and key not in properties,'invalid NAS unit properties')
        properties[key]=value
    require(set(properties)=={'FragmentPath','LoadState'},'incomplete NAS unit properties')
    return properties


def nas_unit_directory():
    directory=nas_private_directory()/'units';directory.mkdir(mode=0o700,exist_ok=True)
    verify_deployment_directory(directory,evidence=True)
    require(directory.lstat().st_gid==ROOT_GID,'unsafe NAS unit directory group')
    fsync_dir(directory.parent)
    return directory


def nas_validate_owned_unit(directory, unit):
    path=directory/unit['name']
    require(read_upload_config_bytes(path,0o600,8192)==unit['content'].encode('ascii'),
            'NAS unit differs from root-owned mount plan')
    properties=nas_unit_fragment(unit['name'])
    require(properties['LoadState']=='loaded' and properties['FragmentPath'] in
            (str(path),'/etc/systemd/system/'+unit['name']), 'NAS unit fragment not owned')
    # The manager may report the linked name, or the backing file. Do not
    # trust a same-name unit if it resolves to another fragment.
    require(Path(properties['FragmentPath']).resolve(strict=True)==path,
            'NAS linked unit points to another authority')
    require(nas_systemctl('show','--property=DropInPaths','--value',unit['name'])=='',
            'NAS unit has unqualified drop-ins')
    return path


def nas_local_wrapper(path, *, existing=False):
    """The signed systemd worker has UMask=0077; service UID needs 0755
    local wrappers. Never chmod a mounted export or an existing directory.
    Caller first proves the entire fresh unmounted path via host mountinfo.
    """
    try:path.mkdir(mode=0o755)
    except FileExistsError:
        require(existing,'NAS wrapper already exists')
    else:
        fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
        try:
            require(os.path.samestat(os.fstat(fd),path.lstat()),'NAS local wrapper identity changed')
            os.fchown(fd,ROOT_UID,ROOT_GID);os.fchmod(fd,0o755);os.fsync(fd)
        finally:os.close(fd)
        fsync_dir(path.parent)
    verify_deployment_directory(path)
    info=path.lstat()
    require(info.st_gid==ROOT_GID and stat.S_IMODE(info.st_mode)==0o755,'NAS wrapper needs exact root-owned 0755 mode')


def nas_stage_mounts(preflight, request, confirm_state, claim_fresh, record_mounts):
    units=preflight['nas_enrollment_units'](request)
    table=Path('/proc/1/mountinfo').read_text(encoding='utf-8',errors='surrogateescape')
    preflight['nas_enrollment_empty_mounts'](request,table)
    directory=nas_unit_directory()
    # Refuse ANY prior key, manager fragment or wrapper; do not adopt an
    # operator's existing mount. Journal ownership is established by caller.
    for unit in units:
        path=directory/unit['name'];where=Path(unit['where']);base=where.parent.parent
        require(not _nfs_profile_present(path) and not _nfs_profile_present(where.parent), 'NAS mount path is reserved')
        require(nas_unit_fragment(unit['name'])=={'LoadState':'not-found','FragmentPath':''},'NAS mount unit already exists')
        verify_deployment_parents(base)
        if _nfs_profile_present(base):
            verify_deployment_directory(base)
            require(base.lstat().st_gid==ROOT_GID and stat.S_IMODE(base.lstat().st_mode)==0o755,'existing NAS mount base requires root-owned 0755')
    claim_fresh()
    for unit in units:
        confirm_state();where=Path(unit['where']);base=where.parent.parent
        nas_local_wrapper(base,existing=True)
        nas_local_wrapper(where.parent)
        nas_local_wrapper(where)
        fsync_dir(base);fsync_dir(where.parent)
        path=directory/unit['name'];write_private_file(path,unit['content'].encode('ascii'),gid=ROOT_GID)
        nas_systemctl('link',str(path));nas_systemctl('daemon-reload')
        nas_validate_owned_unit(directory,unit)
        nas_systemctl('start',unit['name'])
        nas_validate_owned_unit(directory,unit)
        _,mounts=nas_partial_host_mounts(preflight,request)
        record_mounts(mounts)
    confirm_state()
    return units


def nas_partial_host_mounts(preflight,request):
    return preflight['nas_enrollment_partial_mount_identity'](request,Path('/proc/1/mountinfo').read_text(encoding='utf-8',errors='surrogateescape'))


def nas_cleanup_unverified_mounts(preflight,request,expected_mounts):
    """Stop only recorded identities; a lost mount reply cannot confer ownership."""
    units=preflight['nas_enrollment_units'](request);directory=nas_unit_directory()
    require(type(expected_mounts) is list and len(expected_mounts)==len(units),'NAS cleanup mount evidence missing')
    remaining=list(expected_mounts)
    for index in reversed(range(len(units))):
        unit=units[index];path=directory/unit['name'];properties=nas_unit_fragment(unit['name'])
        require(nas_partial_host_mounts(preflight,request)[1]==remaining,'NAS staged mount identity changed; refusing stop')
        if _nfs_profile_present(path):
            require(read_upload_config_bytes(path,0o600,8192)==unit['content'].encode('ascii'),'NAS staged unit changed')
            if properties['LoadState']=='loaded':
                nas_validate_owned_unit(directory,unit)
                nas_systemctl('stop',unit['name']);remaining[index]=None
                require(nas_partial_host_mounts(preflight,request)[1]==remaining,'NAS stage did not unmount exactly')
                nas_systemctl('disable',unit['name'])
            else:require(properties=={'LoadState':'not-found','FragmentPath':''} and remaining[index] is None,'NAS staged unit has uncertain manager state')
        else:require(properties=={'LoadState':'not-found','FragmentPath':''} and remaining[index] is None,'unexpected NAS fragment')
    nas_systemctl('daemon-reload')
    for mount_table in ('/proc/1/mountinfo','/proc/self/mountinfo'):
        preflight['nas_enrollment_empty_mounts'](request,Path(mount_table).read_text(encoding='utf-8',errors='surrogateescape'))
    for unit in units:
        path=directory/unit['name'];where=Path(unit['where'])
        if _nfs_profile_present(path):
            require(read_upload_config_bytes(path,0o600,8192)==unit['content'].encode('ascii'),'NAS staged unit changed')
            path.unlink();fsync_dir(directory)
        for item in (where,where.parent):
            if _nfs_profile_present(item):verify_deployment_directory(item);item.rmdir();fsync_dir(item.parent)


def nas_enable_mounts(preflight, request):
    units=preflight['nas_enrollment_units'](request);directory=nas_unit_directory()
    for unit in units:
        path=nas_validate_owned_unit(directory,unit)
        nas_systemctl('enable',str(path));nas_validate_owned_unit(directory,unit)
        require(nas_systemctl('is-enabled',unit['name'])=='enabled','NAS mount persistence not confirmed')


def nas_release_staged_mounts(preflight, request, mount_ids):
    """Cancel only a fully verified, staged job. Never guess after a lost reply."""
    nas_cleanup_unverified_mounts(preflight,request,mount_ids)


def publish_nas_status(state, allowed_servers, request=None, *, receipt=None, reason=None):
    require(state in NAS_ENROLLMENT_STATES and (reason is None or reason in NAS_ENROLLMENT_REASONS)
            and type(allowed_servers) is frozenset and (receipt is None or type(receipt) is str and HASH.fullmatch(receipt)),
            'invalid NAS status')
    request=request or {}
    require(bool(allowed_servers)==(state!='disabled') and (request.get('server') is None or request['server'] in allowed_servers), 'NAS status policy mismatch')
    require(state!='verified' or receipt is not None,'verified NAS status requires receipt')
    result={'format':NAS_ENROLLMENT_STATUS_FORMAT,'enabled':bool(allowed_servers),
            'state':state,'allowedServers':sorted(allowed_servers),'receiptSha256':receipt,
            'reasonCode':reason,'updatedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    for key in ('requestId','sourceKey','server','exportPath','mode','markerSha256','uploadDirectory'):
        result[key]=request.get(key)
    raw=(canonical(result)+'\n').encode('ascii')
    require(0<len(raw)<=4096,'NAS status exceeds bounded record')
    write_private_file(BASE_DIR/'status'/'nas-enrollment.json',raw,0o640,gid=GID)
    return result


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


def wait_for_install_locks(acquire):
    """Retry only lock acquisition, before any installation mutation.

    Do not hold the shared lock while waiting for the local lock:
    acquire_operation_locks releases it on partial acquisition failure.
    Other worker modes retain their existing nonblocking behavior.
    """
    deadline = time.monotonic() + INSTALL_LOCK_WAIT_SECONDS
    announced = False

    while True:
        try:
            return acquire()
        except BlockingIOError as error:
            if error.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                raise

            remaining = deadline - time.monotonic()

            if remaining <= 0:
                print(
                    'UPDATE_LOCK_WAIT_EXPIRED',
                    file=sys.stderr, flush=True,
                )
                raise

            if not announced:
                print(
                    'UPDATE_LOCK_BUSY_WAIT',
                    file=sys.stderr, flush=True,
                )
                announced = True

            time.sleep(min(INSTALL_LOCK_RETRY_SECONDS, remaining))


def release_operation_locks(descriptors):
    shared, local = descriptors

    try:
        os.close(local)
    finally:
        os.close(shared)


def assert_no_foreign_operation(*, allow_nfs_activation=False, allow_append_activation=False, site_edge_receipt=None, checkpoint_capture=None, nas_state=None, capture_state=None):
    """Reject unfinished maintenance while holding both locks.

    Specialized recovery may bypass only its own exact intent; never both.
    All existing operations use the default and remain fenced.
    """
    require(sum((bool(allow_nfs_activation),bool(allow_append_activation),site_edge_receipt is not None,checkpoint_capture is not None,capture_state is not None))<=1
            and (capture_state is None or nas_state is None),
            'maintenance recovery cannot bypass two operation intents')
    require(allow_nfs_activation or not _nfs_profile_present(
        CONFIG_PATH.parent / EXTERNAL_NFS_ACTIVATION_NAME),
        'unfinished NFS activation requires exact signed replay')
    require(allow_append_activation or not _nfs_profile_present(CONFIG_PATH.parent / EXTERNAL_NFS_APPEND_ACTIVATION_NAME),
            'unfinished NFS append activation requires the signed v3 coordinator')
    require((capture_state is not None and type(capture_state) is dict and capture_state.get('phase') in ('stopped','published'))
            or not _nfs_profile_present(CONFIG_PATH.parent / EXTERNAL_NFS_CAPTURE_ACTIVATION_NAME),
            'unfinished NFS capture activation requires exact signed coordinator replay')

    if nas_state is None:
        require(not _nfs_profile_present(nas_pending_state()),'unfinished NAS operation requires reconciliation')
    else:
        require(nas_read_state()==nas_state and site_edge_receipt is None and checkpoint_capture is None,
                'NAS operation lacks its exact root journal')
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
        'replacement.pending.json',
        'postgres-transition.pending.json',
        'site-edge.pending.json',
        'nas-enrollment.pending.json',
        'nfs-capture.pending.json',
    }
    if site_edge_receipt is not None:
        require(read_site_edge_enrollment_intent() == site_edge_receipt,
                'site edge recovery does not own the current intent')
        blocked.remove('site-edge.pending.json')
    if checkpoint_capture is not None:
        verify_ssd_restart_inhibitor(root/'maintenance.inhibit',checkpoint_capture['marker_identity'],
                                     operation_id=checkpoint_capture['operation_id'],running=False)
        blocked.remove('maintenance.inhibit')

    if capture_state is not None:
        capture_verify_fence(root,capture_state)
        blocked.remove(CAPTURE_CUTOVER_NAME)
        if capture_state['phase'] in ('drained','stopped','published','starting'):
            blocked.remove('maintenance.inhibit')

    if nas_state is not None and nas_state.get('phase') in ('activating','starting','committing'):
        nas_verify_activation_fence(nas_state)
        blocked.remove('nas-enrollment.pending.json')
        if nas_state['phase']=='activating':blocked.remove('maintenance.inhibit')

    for name in os.listdir(root):
        require(
            name not in blocked
            and not name.startswith('restore-migration.'),
            'unfinished maintenance requires operator review',
        )


def github_headers(config, accept):
    headers = {'Accept': accept, 'X-GitHub-Api-Version': '2022-11-28'}
    token = config.get('github_token')
    if token is None:
        token = load_legacy_token()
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


def configured_channel(config):
    channel = config.get('channel', 'release')
    require(channel in ('release', 'test'), 'invalid trusted channel')
    return channel


def load_public_key():
    text = PUBLIC_KEY_PATH.read_text().strip()
    require(bool(BASE64.fullmatch(text)), 'invalid release public key')
    release_key = base64.b64decode(text, validate=True)

    if configured_channel(load_config()) == 'release':
        return release_key

    path = PUBLIC_KEY_PATH.with_name('test-public.b64')
    raw = read_deployment_file(path, 0o644)
    test_key = base64.b64decode(raw.strip(), validate=True)

    require(
        len(test_key) == 44
        and test_key.startswith(
            bytes.fromhex('302a300506032b6570032100')
        )
        and test_key != release_key,
        'invalid separate TEST trust anchor',
    )

    return test_key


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


def validate_test_bundle(value, *, required_sources=()):
    """Validate TEST evidence without claiming RELEASE qualification."""

    require(
        type(value) is dict and set(value) == {
            'format', 'channel', 'tag', 'commit',
            'repository', 'platform', 'images', 'runtime',
            'source_files', 'schema_migrations', 'ci',
            'test_manifest_sha256', 'deployment_status',
            'manifest_sha256',
        },
        'invalid TEST bundle fields',
    )

    commit = value['commit']

    require(
        value['format'] == 'homecloud-test-bundle-v1'
        and value['channel'] == 'test'
        and type(commit) is str
        and re.fullmatch(r'[a-f0-9]{40}', commit)
        and value['tag'] == 'test-' + commit
        and value['repository'] == 'sv3t0v1k/homecloud'
        and value['platform'] == 'linux/amd64'
        and value['deployment_status'] == 'NOT_DEPLOYED',
        'invalid TEST bundle identity',
    )

    ci = value['ci']

    require(
        type(ci) is dict
        and set(ci) == {'run_id', 'attempt', 'workflow'}
        and ci['workflow'] == 'ci-v2-fast.yml'
        and all(
            type(ci[key]) is str
            and re.fullmatch(r'[1-9][0-9]*', ci[key])
            for key in ('run_id', 'attempt')
        ),
        'invalid TEST publication identity',
    )

    sources = value['source_files']

    require(
        type(sources) is dict
        and bool(sources)
        and set(required_sources).issubset(sources)
        and all(
            type(path) is str
            and '\\' not in path
            and all(part not in ('', '.', '..')
                    for part in path.split('/'))
            and type(checksum) is str
            and HASH.fullmatch(checksum)
            for path, checksum in sources.items()
        ),
        'invalid TEST source contract',
    )

    prefix = 'backend/src/migrations/'
    history = []

    for path in sorted(sources):
        if not path.startswith(prefix):
            continue

        match = re.fullmatch(
            r'([1-9][0-9]{12})-([A-Za-z][A-Za-z0-9]*)[.]ts',
            path[len(prefix):],
        )

        require(match is not None, 'invalid TEST migration source')

        stamp, name = match.groups()
        history.append((stamp, name + stamp))

    require(
        bool(history)
        and len({row[0] for row in history}) == len(history)
        and value['schema_migrations'] == [
            row[1] for row in history
        ],
        'invalid TEST migration history',
    )

    digest = re.compile(r'sha256:[a-f0-9]{64}')
    reference = re.compile(
        r'ghcr[.]io/sv3t0v1k/[a-z0-9/_-]+@sha256:[a-f0-9]{64}'
    )

    images = value['images']
    runtime = value['runtime']

    require(
        type(images) is dict
        and set(images) == {'backend', 'frontend'}
        and type(runtime) is dict
        and set(runtime) == {
            'backend', 'frontend', 'postgres', 'ingress'
        },
        'incomplete TEST runtime',
    )

    for role, artifact in runtime.items():
        require(
            type(artifact) is dict
            and set(artifact) == {
                'reference', 'platform_digest', 'config_digest'
            }
            and type(artifact['reference']) is str
            and reference.fullmatch(artifact['reference'])
            and all(
                type(artifact[key]) is str
                and digest.fullmatch(artifact[key])
                for key in ('platform_digest', 'config_digest')
            ),
            'invalid TEST runtime artifact',
        )

        if role in ('postgres', 'ingress'):
            require(
                artifact['reference'].rsplit('@', 1)[1]
                == artifact['platform_digest'],
                'TEST support image is not platform pinned',
            )

    for role, image in images.items():
        repository = 'ghcr.io/' + value['repository'] + '/' + role

        require(
            type(image) is dict
            and set(image) == {
                'repository', 'digest', 'platform_digest',
                'statement_digest', 'revision', 'version',
            }
            and image['repository'] == repository
            and image['revision'] == commit
            and image['version'] == value['tag']
            and all(
                type(image[key]) is str
                and digest.fullmatch(image[key])
                for key in (
                    'digest', 'platform_digest', 'statement_digest'
                )
            ),
            'invalid TEST application image',
        )

        require(
            runtime[role]['reference']
            == repository + '@' + image['digest']
            and runtime[role]['platform_digest']
            == image['platform_digest'],
            'TEST image evidence mismatch',
        )

    require(
        type(value['test_manifest_sha256']) is str
        and HASH.fullmatch(value['test_manifest_sha256']),
        'missing original TEST manifest identity',
    )

    body = {
        key: item for key, item in value.items()
        if key != 'manifest_sha256'
    }

    identity = hashlib.sha256(
        json.dumps(
            body, sort_keys=True, separators=(',', ':')
        ).encode()
    ).hexdigest()

    require(
        value['manifest_sha256'] == identity,
        'TEST bundle checksum mismatch',
    )

    return value


def validate_lock(lock, *, channel='release'):
    require(channel in ('release', 'test'), 'invalid lock channel')

    if channel == 'test':
        validate_test_bundle(
            lock,
            required_sources=USER_DEPLOYMENT_PATHS + UPGRADE_PATHS,
        )
        return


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
    validate_lock(
        installed,
        channel=configured_channel(load_config()),
    )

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

    upgrade = tuple(path for path in UPGRADE_PATHS if path in sources)
    require(not upgrade or upgrade == UPGRADE_PATHS, 'incomplete signed update implementation')
    for name in USER_DEPLOYMENT_PATHS + upgrade:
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
            for name in USER_DEPLOYMENT_PATHS + UPGRADE_PATHS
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

        present = set(found) - set(UPGRADE_PATHS)
        require(present == set(files) - set(UPGRADE_PATHS)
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
        validate_lock(
            lock,
            channel=configured_channel(config),
        )

        identity = dict(lock)
        claimed = identity.pop('manifest_sha256', None)

        require(
            claimed == hashlib.sha256(
                canonical(identity).encode()).hexdigest(),
            'invalid deployment manifest identity',
        )

        expected = deployment_hashes(lock)
        require(set(found) == set(expected) | {lock_name, sig_name},
                'unexpected signed update implementation layout')
        for name, digest in expected.items():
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
    require(
        original.get('format') == candidate.get('format'),
        'deployment channel contract changed',
    )
    current = deployment_hashes(original)
    proposed = deployment_hashes(candidate)

    for name in dict.fromkeys((*current, *proposed)):
        if name not in INSTALLER_ONLY_PATHS:
            require(
                current.get(name) == proposed.get(name),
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


def compose_file_paths(config):
    """Signed source list only; a local override is never a source file."""
    names = config.get('compose_files', RELEASE_COMPOSE_FILES)
    require(type(names) in (tuple, list) and tuple(names) == RELEASE_COMPOSE_FILES,
            'unexpected compose files')
    return tuple(str(Path(config['compose_project_dir']) / name) for name in names)


EXTERNAL_PROFILE_NAME = 'external-libraries.json'
EXTERNAL_PENDING_NAME = 'external-libraries.pending.json'
EXTERNAL_OVERLAY_NAME = 'external-libraries.compose.json'
EXTERNAL_HANDOFF = 'HOMECLOUD_RECOVERY_EXTERNAL_COMPOSE_SHA256'
EXTERNAL_AUTHORITY_HANDOFF = 'HOMECLOUD_RECOVERY_EXTERNAL_AUTHORITY_SHA256'
EXTERNAL_AUTHORITY_KEY = 'external_authority_sha256'
MANUAL_SSD_INTENT = 'HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT'
# Signed worker capability, not a local profile schema version.
EXTERNAL_PROFILE_PROTOCOL = 'external-libraries-parity-v1'
# Additional capability; keep v1 parity exact so historical installed workers
# with existing local libraries can update to a generation supporting NFS.
EXTERNAL_NFS_PROFILE_PROTOCOL = 'external-nfs-readonly-v2'
EXTERNAL_NFS_PROFILE_NAME = 'external-libraries-nfs.json'
EXTERNAL_NFS_PENDING_NAME = 'external-libraries-nfs.pending.json'
EXTERNAL_NFS_ACTIVATION_NAME = 'external-libraries-nfs.activation.json'
EXTERNAL_NFS_PROBE_LOCK = 'external-nfs-probe.lock'
EXTERNAL_NFS_ENV = 'HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES'
# Draft v3 host planner cannot be activated by old v2 maintenance/restore
# paths; the complete signed drain+writer compatibility gate must opt in.
EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL = 'external-nfs-appendonly-v3'
EXTERNAL_NFS_APPEND_PROFILE_NAME = 'external-libraries-nfs-append.json'
EXTERNAL_NFS_APPEND_PENDING_NAME = 'external-libraries-nfs-append.pending.json'
EXTERNAL_NFS_APPEND_ENV = 'HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES'
# Runtime is opt-in via the exact root-owned v3 approval and signed lifecycle.
# Without that profile ordinary local/v2 plans never acquire a writer role.
NFS_APPEND_RUNTIME_ENABLED = True
EXTERNAL_NFS_APPEND_ACTIVATION_NAME = 'external-libraries-nfs-append.activation.json'
EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL = 'external-nfs-resumable-capture-v1'
EXTERNAL_NFS_CAPTURE_PROFILE_NAME = 'external-libraries-nfs-capture.json'
EXTERNAL_NFS_CAPTURE_PENDING_NAME = 'external-libraries-nfs-capture.pending.json'
EXTERNAL_NFS_CAPTURE_ACTIVATION_NAME = 'external-libraries-nfs-capture.activation.json'



def _nfs_profile_present(path):
    # Detect even a dangling symlink without following a potential network path.
    try:
        Path(path).lstat()
        return True
    except FileNotFoundError:
        return False


def qualified_external_compose(config, verified_lock=None, *, enrollment=False, nfs_enrollment=False, append_qualification=None, append_enrollment=False, capture_enrollment=False):
    """Use only the exact root-managed fragment produced by signed preflight."""
    root = CONFIG_PATH.parent
    if append_qualification is None:append_qualification=NFS_APPEND_RUNTIME_ENABLED
    require(all(type(flag) is bool for flag in (enrollment,nfs_enrollment,append_qualification,append_enrollment,capture_enrollment))
            and (not append_enrollment or append_qualification)
            and (not capture_enrollment or append_qualification)
            and sum((enrollment,nfs_enrollment,append_enrollment,capture_enrollment)) <= 1,
            'ambiguous external enrollment')
    append_profile = root / (EXTERNAL_NFS_APPEND_PENDING_NAME if append_enrollment else EXTERNAL_NFS_APPEND_PROFILE_NAME)
    append_present = _nfs_profile_present(append_profile)
    capture_active = root / EXTERNAL_NFS_CAPTURE_PROFILE_NAME
    capture_journal = root / EXTERNAL_NFS_CAPTURE_ACTIVATION_NAME
    capture_profile = root / (EXTERNAL_NFS_CAPTURE_PENDING_NAME if capture_enrollment else EXTERNAL_NFS_CAPTURE_PROFILE_NAME)
    capture_present = _nfs_profile_present(capture_profile)
    require(capture_enrollment or not _nfs_profile_present(capture_journal),
            'unfinished NFS capture activation requires exact signed replay')
    require(not capture_enrollment or capture_present, 'NFS capture pending capability missing')
    require(not (_nfs_profile_present(capture_active) or capture_present) or
            (append_present and append_qualification and not (enrollment or nfs_enrollment or append_enrollment)),
            'NFS capture requires exact existing append authority')
    require(not capture_enrollment or not _nfs_profile_present(capture_active) or _nfs_profile_present(capture_journal),
            'active NFS capture requires exact activation replay')

    require(append_qualification or (not append_present and not _nfs_profile_present(root / EXTERNAL_NFS_APPEND_ACTIVATION_NAME)),
            'NFS append requires complete signed writer and reference-only drain qualification')
    require(append_enrollment or not _nfs_profile_present(root / EXTERNAL_NFS_APPEND_ACTIVATION_NAME),
            'unfinished NFS append activation requires exact signed replay')
    require(not append_enrollment or append_present, 'NFS append pending approval missing')
    require(not append_present or not (enrollment or nfs_enrollment), 'existing NFS append authority cannot be changed by earlier enrollment')
    profile = root / (EXTERNAL_PENDING_NAME if enrollment else EXTERNAL_PROFILE_NAME)
    nfs_profile = root / (EXTERNAL_NFS_PENDING_NAME if nfs_enrollment else EXTERNAL_NFS_PROFILE_NAME)
    overlay = root / EXTERNAL_OVERLAY_NAME
    require(nfs_enrollment or not _nfs_profile_present(root / EXTERNAL_NFS_ACTIVATION_NAME),
            'unfinished NFS activation requires exact signed replay')
    has_local = os.path.lexists(profile)
    has_nfs = _nfs_profile_present(nfs_profile)
    require(not nfs_enrollment or has_nfs, 'NFS pending approval missing')
    require(not (enrollment and has_nfs), 'local enrollment cannot change active NFS approval')
    if not has_local and not has_nfs and not append_present:
        require(enrollment or not os.path.lexists(overlay), 'external library profile missing')
        return None
    configured_channel(config)
    require(config.get('runtime_env') == str(root / 'runtime.env'),
            'external library profile requires the signed local runtime authority')
    try:
        if has_local:
            verify_deployment_parents(profile)
        if has_nfs:
            verify_deployment_parents(nfs_profile)
        if append_present:
            verify_deployment_parents(append_profile)
        if capture_present:
            verify_deployment_parents(capture_profile)
        verify_deployment_directory(root, evidence=True)
        if verified_lock is None:
            verified_lock, _ = verify_local_deployment(config, Deps(), load_public_key())
        require_clean_ssd_baseline(config, verified_lock)
        preflight = load_signed_module(config, verified_lock, 'preflight.py',
                                       directory='deploy/linux')
        if append_present:
            require(preflight.get('EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL') == EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL,
                    'signed generation lacks NFS append profile support')
            qualify=preflight.get('qualify_external_append_sources')
            require(callable(qualify), 'signed generation lacks paired NFS append qualification')
        elif has_nfs:
            require(preflight.get('EXTERNAL_NFS_PROFILE_PROTOCOL') == EXTERNAL_NFS_PROFILE_PROTOCOL,
                    'signed generation lacks NFS read-only profile support')
            qualify = preflight.get('qualify_external_sources')
            require(callable(qualify), 'signed generation lacks combined NFS profile support')
        else:
            qualify = preflight.get('qualify_external_profile')
            require(callable(qualify), 'signed generation lacks external library profile support')
        _, inventory, raw = read_upload_lifecycle_inventory()
        ssd = read_upload_lifecycle_contract(config, verified_lock)
        require(ssd['mode'] == 'on' and type(inventory.get('upload')) is dict,
                'external profiles require signed SSD ON maintenance fencing')
        protected = [Path(config['compose_project_dir']), root, BASE_DIR]
        for role in ('ssd', 'hdd', 'upload'):
            entry = inventory[role]
            for field in ('mount', 'data'):
                if field in entry:
                    require(type(entry[field]) is str and Path(entry[field]).is_absolute(),
                            'invalid protected host disk path')
                    protected.append(Path(entry[field]))
        approval = read_upload_config_bytes(profile, 0o600, 16384) if has_local else None
        nfs_approval = read_upload_config_bytes(nfs_profile, 0o600, 16384) if has_nfs else None
        append_approval=read_upload_config_bytes(append_profile,0o600,16384) if append_present else None
        capture_approval=read_upload_config_bytes(capture_profile,0o600,4096) if capture_present else None
        if capture_enrollment and _nfs_profile_present(capture_active):
            require(read_upload_config_bytes(capture_active,0o600,4096)==capture_approval,
                    'active NFS capture capability is immutable')

        planned = (qualify(profile,nfs_profile,append_profile,protected_paths=protected,enrollment=append_enrollment)
                   if append_present else qualify(profile, nfs_profile, protected_paths=protected, enrollment=nfs_enrollment)
                   if has_nfs else qualify(profile, protected_paths=protected))
        if capture_present:
            require(preflight.get('EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL')==EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL,
                    'signed generation lacks NFS capture capability support')
            project_capture=preflight.get('project_qualified_capture_envelope')
            require(callable(project_capture),'signed generation lacks NFS capture qualification')
            planned=project_capture(planned,append_approval,capture_approval)

        require(type(planned) is dict and set(planned) == {'services'}
                and type(planned['services']) is dict and set(planned['services']) == ({'backend','nfs-append-writer'} if append_present else {'backend'})
                and type(planned['services']['backend']) is dict,
                'invalid signed external library plan')
        wanted = (canonical(planned) + '\n').encode('ascii')
        require(len(wanted) <= 32768, 'external library overlay too large')
        if not enrollment and not nfs_enrollment and not append_enrollment and not capture_enrollment:
            require(read_upload_config_bytes(overlay, 0o600, 32768) == wanted,
                    'external library overlay does not match the current approved mount')
        require(read_upload_lifecycle_inventory()[2] == raw
                and (read_upload_config_bytes(profile, 0o600, 16384) == approval if has_local
                     else not os.path.lexists(profile))
                and (read_upload_config_bytes(nfs_profile, 0o600, 16384) == nfs_approval if has_nfs
                     else not _nfs_profile_present(nfs_profile))
                and (read_upload_config_bytes(append_profile,0o600,16384)==append_approval if append_present else not _nfs_profile_present(append_profile))
                and (read_upload_config_bytes(capture_profile,0o600,4096)==capture_approval if capture_present else not _nfs_profile_present(capture_profile))
                and (not capture_enrollment or not _nfs_profile_present(capture_active)
                     or read_upload_config_bytes(capture_active,0o600,4096)==capture_approval),
                'protected disks or approval changed during external library qualification')
        overlay_sha256 = hashlib.sha256(wanted).hexdigest()
        if append_present:
            authority={'format':'external-libraries-parity-v3',
                       'local_profile_sha256':hashlib.sha256(approval).hexdigest() if has_local else None,
                       'nfs_profile_sha256':hashlib.sha256(nfs_approval).hexdigest() if has_nfs else None,
                       'nfs_append_profile_sha256':hashlib.sha256(append_approval).hexdigest(),
                       'overlay_sha256':overlay_sha256}
            if capture_present:
                authority.update(format='external-libraries-parity-v3-capture-v1',
                                 nfs_capture_capability_sha256=hashlib.sha256(capture_approval).hexdigest())
        elif has_nfs:
            authority = {'format': 'external-libraries-parity-v2',
                         'local_profile_sha256': hashlib.sha256(approval).hexdigest() if has_local else None,
                         'nfs_profile_sha256': hashlib.sha256(nfs_approval).hexdigest(),
                         'overlay_sha256': overlay_sha256}
        else:
            authority = {'profile_sha256': hashlib.sha256(approval).hexdigest(),
                         'overlay_sha256': overlay_sha256}
        return {'path': str(overlay), 'sha256': overlay_sha256,
                'authority_sha256': hashlib.sha256(canonical(authority).encode('ascii')).hexdigest(),
                'backend': planned['services']['backend'], 'payload': wanted,
                'ssd': ssd, **({'append_writer':planned['services']['nfs-append-writer']} if append_present else {})}
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        raise Refusal('external library profile or mounts unavailable') from error


# Durable root generation authority. Stored inside the existing persistent,
# read-only backend maintenance bind; service UID has no write access.
_APPEND_UUID=re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
_APPEND_SOURCE=re.compile(r'nfs-append-v1:[0-9a-f]{64}')
_APPEND_GENERATION_FORMAT='homecloud-nfs-append-generation-v1'
_APPEND_ROLE='nfs-append-writer'
_APPEND_IPC=Path('/run/homecloud-nfs-append/transport')

_APPEND_TMPFILES=Path('/etc/tmpfiles.d/homecloud-nfs-append.conf')
_APPEND_TMPFILES_BODY=(b'd /run/homecloud-nfs-append 0755 root root -\n'
                      b'd /run/homecloud-nfs-append/transport 0700 1001 65533 -\n')

def require_append_tmpfiles():
    # Explicit root-managed boot prerequisite. Do not repair or adopt a
    # foreign /run directory, create a systemd unit or mount a NAS silently.
    verify_deployment_parents(_APPEND_TMPFILES)
    require(read_upload_config_bytes(_APPEND_TMPFILES,0o644,4096)==_APPEND_TMPFILES_BODY,
            'install the exact NFS append local IPC boot recipe before activation')

def validate_append_generation_receipt(value):
    require(type(value) is dict and set(value)=={'format','generationId','sourceIdentity','containerId','bootId','authoritySha256','phase','startedAt','cgroup'},
            'invalid NFS append generation receipt')
    require(value['format']==_APPEND_GENERATION_FORMAT and value['phase'] in ('active','retired')
            and all(type(value[k]) is str and _APPEND_UUID.fullmatch(value[k]) for k in ('generationId','bootId'))
            and all(type(value[k]) is str and HASH.fullmatch(value[k]) for k in ('containerId','authoritySha256'))
            and type(value['sourceIdentity']) is str and _APPEND_SOURCE.fullmatch(value['sourceIdentity'])
            and type(value['startedAt']) is str and re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z',value['startedAt'])
            and not value['startedAt'].startswith('0001-')
            and value['cgroup'] in ('/system.slice/docker-'+value['containerId']+'.scope','/docker/'+value['containerId']),
            'invalid NFS append generation identity')
    return dict(value)

def append_retirement_decision(receipt,*,boot,removed,cgroup_absent):
    receipt=validate_append_generation_receipt(receipt)
    require(receipt['phase']=='active' and type(boot) is str and _APPEND_UUID.fullmatch(boot)
            and type(removed) is bool and type(cgroup_absent) is bool
            and (receipt['bootId']!=boot or (removed and cgroup_absent)),
            'NFS append generation retirement not proved')
    return dict(receipt,phase='retired')

def append_ledger_directory(*,create=False):
    root=CONFIG_PATH.parent/'maintenance';verify_deployment_parents(root)
    initial=root.lstat();require(stat.S_ISDIR(initial.st_mode) and (initial.st_uid,initial.st_gid,stat.S_IMODE(initial.st_mode))==(ROOT_UID,ROOT_GID,0o711),
            'invalid NFS append root authority directory')
    directory=root/'nfs-append-generations'
    if create and not _nfs_profile_present(directory):
        directory.mkdir(mode=0o755);os.chmod(directory,0o755);fsync_dir(root)
    verify_deployment_directory(directory)
    info=directory.lstat();require((info.st_uid,info.st_gid,stat.S_IMODE(info.st_mode))==(ROOT_UID,ROOT_GID,0o755)
            and os.path.samestat(initial,root.lstat()), 'invalid NFS append ledger authority')
    return directory

def append_ledger_read(directory,name):
    require(name=='active.json' or re.fullmatch(r'retired-[0-9a-f-]{36}\.json',name),'invalid NFS append ledger key')
    path=directory/name
    if not _nfs_profile_present(path):return None
    raw=read_upload_config_bytes(path,0o644,4096)
    value=validate_append_generation_receipt(json.loads(raw,object_pairs_hook=unique_upload_json))
    require(raw==(canonical(value)+'\n').encode('ascii') and (name=='active.json' and value['phase']=='active' or
            name=='retired-'+value['generationId']+'.json' and value['phase']=='retired'),'invalid NFS append ledger content')
    return value

def append_ledger_publish_retired(directory,active,*,boot,removed,cgroup_absent):
    require(append_ledger_read(directory,'active.json')==active,'NFS append active receipt changed')
    retired=append_retirement_decision(active,boot=boot,removed=removed,cgroup_absent=cgroup_absent)
    name='retired-'+retired['generationId']+'.json'
    existing=append_ledger_read(directory,name)
    if existing is None:write_private_file(directory/name,(canonical(retired)+'\n').encode('ascii'),mode=0o644,gid=ROOT_GID)
    else:require(existing==retired,'NFS append retired receipt changed')
    require(append_ledger_read(directory,name)==retired and append_ledger_read(directory,'active.json')==active,
            'NFS append retirement publication changed')
    (directory/'active.json').unlink();fsync_dir(directory)
    return retired

def append_boot_id():
    boot=Path('/proc/sys/kernel/random/boot_id').read_text(encoding='ascii').strip()
    require(_APPEND_UUID.fullmatch(boot),'invalid NFS append boot identity');return boot

def append_host_cgroup(pid,container):
    require(type(pid) is int and pid>0 and type(container) is str and HASH.fullmatch(container),'invalid NFS append container process')
    path=Path('/proc')/str(pid)/'cgroup'
    raw=path.read_text(encoding='ascii');matches=re.fullmatch(r'0::([^\n]+)\n',raw)
    expected=('/system.slice/docker-'+container+'.scope','/docker/'+container)
    require(matches and matches[1] in expected,'NFS append cgroup not exclusively owned')
    group=Path('/sys/fs/cgroup')/matches[1].lstrip('/')
    require(group.is_dir() and str(pid) in (group/'cgroup.procs').read_text(encoding='ascii').split(),
            'NFS append cgroup process unavailable')
    return matches[1]

def append_ipc_snapshot():
    # Never traverse the export. Walk the fixed local IPC path one component at
    # a time, before accessing service-owned entries. Host signed preflight
    # also proves IPC local FS type and excludes path aliases.
    flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC
    fd=os.open('/',flags)
    try:
        for part in _APPEND_IPC.parts[1:]:
            info=os.fstat(fd);require(info.st_uid==ROOT_UID and not info.st_mode&0o022,'unsafe NFS append IPC parent')
            child=os.open(part,flags,dir_fd=fd);os.close(fd);fd=child
        info=os.fstat(fd);require((info.st_uid,info.st_gid,stat.S_IMODE(info.st_mode))==(1001,65533,0o700),'invalid NFS append IPC directory')
        visible=os.stat(_APPEND_IPC,follow_symlinks=False);require(os.path.samestat(info,visible),'NFS append IPC moved')
        before=os.stat('generation.json',dir_fd=fd,follow_symlinks=False)
        permit=lambda v: stat.S_ISREG(v.st_mode) and (v.st_uid,v.st_gid,stat.S_IMODE(v.st_mode),v.st_nlink)==(1001,65533,0o600,1) and 0<v.st_size<=1024
        require(permit(before),'invalid writer generation identity file')
        g=os.open('generation.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC,dir_fd=fd)
        try:
            actual=os.fstat(g);require(permit(actual) and os.path.samestat(before,actual),'writer generation file replaced')
            raw=os.read(g,1025);require(len(raw)==actual.st_size and os.path.samestat(actual,os.stat('generation.json',dir_fd=fd,follow_symlinks=False)), 'writer generation file changed')
        finally:os.close(g)
        value=json.loads(raw,object_pairs_hook=unique_upload_json)
        require(type(value) is dict and set(value)=={'format','generationId','sourceIdentity','containerHostname'}
                and value['format']=='homecloud-nfs-append-writer-v1' and type(value['generationId']) is str and _APPEND_UUID.fullmatch(value['generationId'])
                and type(value['sourceIdentity']) is str and _APPEND_SOURCE.fullmatch(value['sourceIdentity'])
                and type(value['containerHostname']) is str and re.fullmatch(r'[a-f0-9]{12}',value['containerHostname']), 'invalid writer generation identity')
        socket=os.stat('writer.sock',dir_fd=fd,follow_symlinks=False)
        require(stat.S_ISSOCK(socket.st_mode) and (socket.st_uid,socket.st_gid,stat.S_IMODE(socket.st_mode),socket.st_nlink)==(1001,65533,0o600,1),'invalid writer local socket')
        require(os.path.samestat(info,os.stat(_APPEND_IPC,follow_symlinks=False)),'writer IPC changed')
        return {'generation':value,'directory':[info.st_dev,info.st_ino],'file':[before.st_dev,before.st_ino],'socket':[socket.st_dev,socket.st_ino]}
    finally:os.close(fd)

def inspect_qualified_append_writer(config,deps,installed,project,binding,*,allow_stopped=False,allow_created=False):
    """Use only signed exact Compose application image and actual capless writer.
    No export observation or network call to the NAS occurs here.
    """
    require(type(binding) is dict and 'append_writer' in binding and type(allow_created) is bool
            and (not allow_created or (not allow_stopped and
                'HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES' in binding['append_writer'].get('environment',{}))),
            'NFS append writer not approved')
    command=qualified_compose_command(config,binding,upload_receipt=binding['ssd'])
    docker=command[:command.index('compose')]
    rendered=json.loads(check_output(config,deps,command+['config','--format','json'],timeout=15))
    compat=load_signed_module(config,installed,'update-compatibility.py')
    normalize_external_compose(compat,rendered,binding)
    require(rendered.get('name')==project,'NFS append project changed')
    role=_APPEND_ROLE
    cid=check_output(config,deps,command+['ps','--all','-q',role],timeout=10)
    require(HASH.fullmatch(cid),'expected exactly one NFS append writer container')
    item=json.loads(check_output(config,deps,docker+['container','inspect','--format','{{json .}}',cid],timeout=10))
    actual=item['Config'];host=item['HostConfig'];state=item['State'];labels=actual['Labels']
    rendered_service=rendered['services'][role]
    image=lock_image_refs(installed)[0];hash_row=check_output(config,deps,command+['config','--hash',role],timeout=10).split()
    files=[command[i+1] for i in range(len(command)-1) if command[i]=='-f']
    require(item['Id']==cid and labels.get('com.docker.compose.project')==project and labels.get('com.docker.compose.service')==role
            and labels.get('com.docker.compose.oneoff')=='False' and labels.get('com.docker.compose.project.working_dir')==config['compose_project_dir']
            and labels.get('com.docker.compose.project.config_files')==','.join(files) and len(hash_row)==2 and hash_row[0]==role
            and HASH.fullmatch(hash_row[1]) and labels.get('com.docker.compose.config-hash')==hash_row[1], 'untrusted writer project or Compose identity')
    require(actual.get('Image')==image==rendered_service['image'] and actual.get('User')=='1001:65533' and actual.get('Hostname')==cid[:12]
            and actual.get('Entrypoint')==rendered_service['entrypoint'] and actual.get('Cmd') in ([],None), 'untrusted NFS append writer image/entrypoint')
    require(check_output(config,deps,docker+['image','inspect','--format','{{.Id}} {{.Os}}/{{.Architecture}}',image],timeout=10)==item['Image']+' linux/amd64','NFS append writer image changed')
    expected={'NetworkMode':'none','ReadonlyRootfs':True,'CapDrop':['ALL'],'SecurityOpt':['no-new-privileges:true'],
              'Memory':268435456,'MemorySwap':268435456,'NanoCpus':1000000000,'PidsLimit':32,'PidMode':'','IpcMode':'private','CgroupnsMode':'private','Init':True}
    require(all(host.get(k)==v for k,v in expected.items()) and not any(host.get(k) for k in ('CapAdd','Privileged','Devices','Links','ExtraHosts','VolumesFrom','DeviceRequests','PortBindings')),
            'untrusted NFS append writer sandbox')
    require(host.get('RestartPolicy')=={'Name':'unless-stopped','MaximumRetryCount':0},'invalid writer restart policy')
    health=actual.get('Healthcheck');require(type(health) is dict and health.get('Test')==rendered_service['healthcheck']['test']
            and health.get('Interval')==5000000000 and health.get('Timeout')==3000000000 and health.get('Retries')==5
            and health.get('StartPeriod',0)==0 and not health.get('Disable',False),'untrusted NFS append writer readiness command')
    require(type(item.get('Mounts')) is list and all(m.get('Type')=='bind' and m.get('Propagation')=='rprivate' for m in item['Mounts']),
            'untrusted writer mount propagation')
    env={}
    for value in actual.get('Env',[]):
        k,sep,v=value.partition('=');require(sep and k not in env,'invalid writer environment');env[k]=v
    raw=rendered_service['environment']['HOMECLOUD_NFS_APPEND_WRITER_SOURCES']
    capture_key='HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES'
    if capture_key in rendered_service['environment']:
        require(env.pop(capture_key,None)==rendered_service['environment'][capture_key],'NFS append capture runtime envelope changed')
    require(env.pop('HOMECLOUD_NFS_APPEND_WRITER_SOURCES',None)==raw and all(k in ('PATH','HOSTNAME','HOME','NODE_VERSION','YARN_VERSION','NODE_ENV','LANG') or k=='UV_USE_IO_URING' and v=='0' for k,v in env.items()),
            'untrusted writer environment')
    verify_recovery_mounts(config,deps,docker,role,cid,rendered_service,read_runtime_values(config))
    require(state.get('Paused') is False and state.get('Restarting') is False and state.get('Dead') is False,'invalid NFS append writer state')
    if allow_created and state.get('Status')=='created':
        require(state.get('Running') is False and state.get('Pid')==0 and item.get('RestartCount')==0
                and re.fullmatch(r'0001-01-01T00:00:00(?:\.0+)?Z',state.get('StartedAt','')),
                'NFS capture writer is not a never-started signed candidate')
        return {'containerId':cid,'startedAt':state['StartedAt'],'created':True}
    if allow_stopped and state.get('Status')=='exited' and state.get('Running') is False and state.get('Pid')==0:
        return {'containerId':cid,'startedAt':state['StartedAt'],'stopped':True}
    require(state.get('Running') is True and state.get('Status')=='running' and state.get('Health',{}).get('Status')=='healthy','writer not locally ready')
    preflight=load_signed_module(config,installed,'preflight.py',directory='deploy/linux');identity=preflight['_ext_append_identity'](json.loads(raw)[0])
    ipc=append_ipc_snapshot();g=ipc['generation'];require(g['sourceIdentity']==identity and g['containerHostname']==cid[:12],'writer generation source/container mismatch')
    proof=validate_append_generation_receipt({'format':_APPEND_GENERATION_FORMAT,'phase':'active','generationId':g['generationId'],'sourceIdentity':identity,
          'containerId':cid,'bootId':append_boot_id(),'startedAt':state['StartedAt'],'authoritySha256':binding['authority_sha256'],'cgroup':append_host_cgroup(state['Pid'],cid)})
    require(check_output(config,deps,command+['ps','--all','-q',role],timeout=10)==cid and append_ipc_snapshot()==ipc,'NFS append writer changed during qualification')
    return {'receipt':proof,'ipc':ipc,'stopped':False}

def register_qualified_append_generation(config,deps,installed,project,binding):
    # Caller owns both signed host operation locks. A previous boot can never
    # relaunch the old process generation; same-boot mismatch needs retirement.
    current=inspect_qualified_append_writer(config,deps,installed,project,binding)
    receipt=current['receipt'];directory=append_ledger_directory(create=True)
    require(not _nfs_profile_present(directory/'retirement.pending.json'),'unfinished writer retirement requires signed replay')
    old=append_ledger_read(directory,'active.json')
    if old!=receipt:
        if old is not None:
            append_ledger_publish_retired(directory,old,boot=receipt['bootId'],removed=False,cgroup_absent=False)
        require(append_ledger_read(directory,'retired-'+receipt['generationId']+'.json') is None,'retired generation cannot reactivate')
        require(inspect_qualified_append_writer(config,deps,installed,project,binding)==current,'writer runtime changed before registration')
        write_private_file(directory/'active.json',(canonical(receipt)+'\n').encode('ascii'),mode=0o644,gid=ROOT_GID)
    require(append_ledger_read(directory,'active.json')==receipt and inspect_qualified_append_writer(config,deps,installed,project,binding)==current,'writer generation registration changed')
    return receipt


def append_cleanup_retired_ipc(ipc):
    """Remove only the exact old generation's private two local entries.
    Caller has already proved retirement and immutable root receipt.
    """
    fd=os.open(_APPEND_IPC,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        info=os.fstat(fd)
        require((info.st_uid,info.st_gid,stat.S_IMODE(info.st_mode))==(1001,65533,0o700)
                and [info.st_dev,info.st_ino]==ipc['directory'] and os.path.samestat(info,os.stat(_APPEND_IPC,follow_symlinks=False)),
                'retired writer IPC directory changed')
        require(set(os.listdir(fd))<= {'generation.json','writer.sock'},'unexpected retired writer IPC entry')
        for name,key,kind in (('writer.sock','socket',stat.S_ISSOCK),('generation.json','file',stat.S_ISREG)):
            try:value=os.stat(name,dir_fd=fd,follow_symlinks=False)
            except FileNotFoundError:continue # exact journal permits interrupted cleanup replay
            require(kind(value.st_mode) and [value.st_dev,value.st_ino]==ipc[key]
                    and (value.st_uid,value.st_gid,stat.S_IMODE(value.st_mode),value.st_nlink)==(1001,65533,0o600,1),
                    'retired writer IPC identity changed')
            os.unlink(name,dir_fd=fd)
        os.fsync(fd)
        require(not os.listdir(fd) and os.path.samestat(info,os.stat(_APPEND_IPC,follow_symlinks=False)), 'retired writer IPC changed after cleanup')
    finally:os.close(fd)

def append_stopped_writer_matches(receipt,current,*,explicit_stopped_restart=False):
    if not (type(current) is dict and current.get('stopped') is True
            and current.get('containerId')==receipt['containerId']):return False
    if current.get('startedAt')==receipt['startedAt']:return True
    if not explicit_stopped_restart:return False
    # Docker's automatic restart can change StartedAt without granting a new
    # generation: the fixed writer refuses any pre-existing private transport.
    # Only the explicit stopped recovery path may accept that same container;
    # its original generation IPC and later exact removal remain mandatory.
    try:validate_append_generation_receipt(dict(receipt,startedAt=current.get('startedAt')))
    except Refusal:return False
    return True


def retire_qualified_append_generation(config,deps,installed,project,binding,confirm_closed,*,explicit_stopped_restart=False):
    """Owned drain/retirement only. Hold durable admission closure and exact
    host locks through this function. Do not equate absence to successful stop.
    Replay after stop/rm/receipt/IPC removal using only the root-owned intent.
    """
    require(callable(confirm_closed) and type(explicit_stopped_restart) is bool,'missing closed NFS append admission proof')
    confirm_closed()
    directory=append_ledger_directory();journal=directory/'retirement.pending.json'
    old=append_ledger_read(directory,'active.json');prior=None
    if _nfs_profile_present(journal):
        prior=json.loads(read_upload_config_bytes(journal,0o600,8192),object_pairs_hook=unique_upload_json)
        require(type(prior) is dict and set(prior)=={'format','receipt','ipc'} and prior['format']=='homecloud-nfs-append-retirement-v1',
                'invalid NFS append retirement intent')
        receipt=validate_append_generation_receipt(prior['receipt']);require(receipt['phase']=='active','invalid writer retirement phase')
        require(old==receipt or (old is None and append_ledger_read(directory,'retired-'+receipt['generationId']+'.json')==dict(receipt,phase='retired')),
                'retiring writer generation authority changed')
        ipc=prior['ipc']
    else:
        require(old is not None,'no registered writer generation to retire')
        receipt=old;current=inspect_qualified_append_writer(config,deps,installed,project,binding,allow_stopped=True)
        if current['stopped']:
            require(append_stopped_writer_matches(receipt,current,explicit_stopped_restart=explicit_stopped_restart),'stopped writer identity changed')
            ipc=append_ipc_snapshot()
            require(ipc['generation']['generationId']==receipt['generationId'] and ipc['generation']['sourceIdentity']==receipt['sourceIdentity']
                    and ipc['generation']['containerHostname']==receipt['containerId'][:12],'stopped writer IPC identity differs')
        else:
            require(current['receipt']==receipt,'writer generation changed before retirement');ipc=current['ipc']
        prior={'format':'homecloud-nfs-append-retirement-v1','receipt':receipt,'ipc':ipc}
        write_private_file(journal,(canonical(prior)+'\n').encode('ascii'),gid=ROOT_GID)
    require(receipt['authoritySha256']==binding['authority_sha256'], 'NFS append retirement scope changed')
    boot=append_boot_id()
    if receipt['bootId']!=boot:
        # Reboot retired the old PID namespace/cgroup and /run transport.
        # Never unlink a new boot's socket using pre-reboot inode evidence.
        require(_nfs_profile_present(journal),'missing interrupted writer retirement intent')
        confirm_closed()
        retired=dict(receipt,phase='retired')
        if append_ledger_read(directory,'active.json') is not None:
            require(append_ledger_publish_retired(directory,receipt,boot=boot,removed=False,cgroup_absent=False)==retired,'old boot retirement receipt differs')
        else:require(append_ledger_read(directory,'retired-'+receipt['generationId']+'.json')==retired,'missing old boot retirement')
        journal.unlink();fsync_dir(directory)
        return retired
    command=qualified_compose_command(config,binding,upload_receipt=binding['ssd']);docker=docker_prefix(config);cid=receipt['containerId']
    def selected():
        current=check_output(config,deps,command+['ps','--all','-q',_APPEND_ROLE],timeout=10)
        require(not current or current==cid,'another writer appears during retirement');return current
    confirm_closed()
    if selected():
        runtime=inspect_qualified_append_writer(config,deps,installed,project,binding,allow_stopped=True)
        if not runtime['stopped']:
            require(not explicit_stopped_restart and runtime['receipt']==receipt and runtime['ipc']==ipc,'writer changed before stop')
            check_output(config,deps,docker+['stop','--time','15',cid],timeout=25)
        else:
            require(append_stopped_writer_matches(receipt,runtime,explicit_stopped_restart=explicit_stopped_restart),'stopped writer identity changed')
        stopped=inspect_qualified_append_writer(config,deps,installed,project,binding,allow_stopped=True)
        require(append_stopped_writer_matches(receipt,stopped,explicit_stopped_restart=explicit_stopped_restart)
                and (not runtime['stopped'] or stopped==runtime) and append_ipc_snapshot()==ipc,'writer stop or original IPC not proved')
        confirm_closed()
        require(inspect_qualified_append_writer(config,deps,installed,project,binding,allow_stopped=True)==stopped
                and append_ipc_snapshot()==ipc,'stopped writer changed before removal')
        check_output(config,deps,docker+['rm',cid],timeout=20)
    require(not selected(),'removed writer still selected')
    # Docker's exact ID filter plus owned cgroup absence, not just missing PID.
    require(not check_output(config,deps,docker+['ps','--all','--quiet','--no-trunc','--filter','id='+cid],timeout=10), 'retired writer still exists')
    path=Path('/sys/fs/cgroup')/receipt['cgroup'].lstrip('/')
    require(not _nfs_profile_present(path),'retired writer cgroup still exists')
    confirm_closed()
    retired=dict(receipt,phase='retired')
    if append_ledger_read(directory,'active.json') is not None:
        require(append_ledger_publish_retired(directory,receipt,boot=append_boot_id(),removed=True,cgroup_absent=True)==retired,'writer retirement publication differs')
    else:require(append_ledger_read(directory,'retired-'+receipt['generationId']+'.json')==retired,'missing writer retirement proof')
    append_cleanup_retired_ipc(ipc)
    require(not selected() and append_ledger_read(directory,'active.json') is None,'retired writer changed during cleanup')
    journal.unlink();fsync_dir(directory)
    return retired


def external_authority_sha256(binding):
    return None if binding is None else binding['authority_sha256']


def external_binding_has_append(binding):
    return binding is not None and 'append_writer' in binding

def external_binding_has_nfs(binding):
    return binding is not None and EXTERNAL_NFS_ENV in binding['backend']['environment']


def require_external_checkpoint_helper(helper, *, nfs=False, append=False):
    require(helper.get('EXTERNAL_AUTHORITY_HANDOFF') == EXTERNAL_AUTHORITY_HANDOFF,
            'signed helper cannot bind external library checkpoint authority')
    require(not nfs or helper.get('EXTERNAL_NFS_PROFILE_PROTOCOL') == EXTERNAL_NFS_PROFILE_PROTOCOL,
            'signed helper cannot preserve reference-only NFS sources')
    require(not append or helper.get('EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL') == EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL,
            'signed helper cannot preserve NFS append lifecycle')


def normalize_external_compose(compatibility, project, binding):
    if binding is not None and 'append_writer' in binding:
        helper=compatibility.get('without_qualified_append_external')
        require(callable(helper),'signed generation cannot preserve NFS append projection')
        return helper(project,binding['backend'],binding['append_writer'])
    helper = compatibility.get('without_qualified_external')
    if helper is None:
        require(binding is None, 'signed generation cannot preserve external libraries')
        return project
    require(callable(helper), 'invalid signed external library verifier')
    return helper(project, binding['backend'] if binding is not None else None)


def base_compose_command(config, *, upload_receipt=None):
    base = ['docker', '--config', config['docker_config'],
            '--host', 'unix:///var/run/docker.sock',
            'compose', '--project-directory', config['compose_project_dir'],
            '--env-file', config['runtime_env']]
    for name in compose_file_paths(config):
        base += ['-f', name]

    # Only an explicitly qualified local receipt may extend the signed list.
    # This builder does not itself authorize a lifecycle transition.
    if upload_receipt is not None:
        require(type(upload_receipt) is dict
                and upload_receipt.get('mode') in ('off', 'on'),
                'invalid upload Compose receipt')
        override = upload_receipt.get('override')
        if upload_receipt['mode'] == 'on':
            require(type(override) is str
                    and Path(override).is_absolute()
                    and str(Path(override)) == override
                    and '..' not in Path(override).parts
                    and Path(override).name == 'upload-ssd.compose.json',
                    'invalid qualified upload override')
            base += ['-f', override]
        else:
            require(override is None, 'SSD OFF cannot supply an override')

    return base


def qualified_compose_command(config, binding, *args, upload_receipt=None, include_site_edge=True):
    if binding is not None:
        require(upload_receipt is None or upload_receipt == binding['ssd'],
                'external and SSD authorities differ')
        upload_receipt = binding['ssd']
    base = base_compose_command(config, upload_receipt=upload_receipt)
    if binding is not None:
        require(binding['path'] == str(CONFIG_PATH.parent / EXTERNAL_OVERLAY_NAME),
                'invalid external library overlay reference')
        base += ['-f', binding['path']]
    if include_site_edge:
        edge=qualified_active_site_edge(config)
        if edge is not None: base+=['-f',edge['path']]
    return base + list(args)


def compose_command(config, *args, upload_receipt=None, include_site_edge=True):
    return qualified_compose_command(config, qualified_external_compose(config),
                                     *args, upload_receipt=upload_receipt,include_site_edge=include_site_edge)


def compose(config, deps, *args):
    if args and args[0] in ('stop','down'):
        close_active_site_edge(config,deps)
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
    smoke_https(config, deps)


def smoke_https(config, deps):
    edge=qualified_active_site_edge(config,deps=deps)
    if edge is not None:
        intent=edge['intent']
        handler=SignedSiteEdgeHandoff(config,deps,None)
        actual=handler.outer_if_present(intent,edge)
        require(actual is not None and actual['State']['Running'] is True,
                'active site edge public owner is not running')
        # Do not mistake the expected public 503 for healthy application. The
        # private ingress is separately checked during storage/update lifecycle.
        site_edge_private_probe(edge['private'],config['public_host'])
        return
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


def load_signed_module(config, lock, name, directory='deploy/user'):
    relative = directory + '/' + name
    path = Path(config['compose_project_dir']) / relative
    digest = lock['source_files'].get(relative)
    require(digest is not None, 'release does not provide the signed update module')
    content = read_deployment_file(path, 0o644)
    require(hashlib.sha256(content).hexdigest() == digest,
            'signed update module changed')
    module = {'__file__': str(path), '__name__': name[:-3]}
    exec(compile(content, str(path), 'exec'), module)
    return module


def load_release_catalog(config, deps, public_der, deployment):
    catalog = load_signed_module(config, deployment, 'release-catalog.py')
    channel = active_channel(config)

    def fetch():
        try:
            return direct_asset(deps, CATALOG_ASSETS[channel])
        except (OSError, urllib.error.URLError):
            raise catalog['CatalogUnavailable']('catalogue transport unavailable') from None

    return catalog['load_catalog'](
        fetch, lambda raw, sig: verify_signature(raw, sig, public_der, deps),
        BASE_DIR / (channel + '-catalog.json'), channel=channel,
        now=lambda: int(deps.now().timestamp()),
    )


def direct_asset(deps, url):
    status, headers, body = deps.http_get(url)
    if status == 302:
        location = headers.get('Location') or headers.get('location') or ''
        target = urllib.request.urlparse(location)
        require(target.scheme == 'https' and target.hostname in ASSET_HOSTS
                and target.username is None and target.password is None
                and target.port in (None, 443), 'unexpected release asset redirect')
        status, _, body = deps.http_get(location)
    if status in (408, 429, 500, 502, 503, 504):
        raise OSError('release asset host temporarily unavailable')
    require(status == 200 and len(body) <= MAX_BODY, 'release asset unavailable')
    return body


def update_work_dir(config):
    root = Path(config['compose_project_dir'])
    directory = root.parent / '.homecloud-updater'
    directory.mkdir(mode=0o700, exist_ok=True)
    verify_deployment_directory(directory, evidence=True)
    fsync_dir(directory.parent)
    return directory


def write_private_file(path, payload, mode=0o600, gid=0):
    descriptor, temporary = tempfile.mkstemp(prefix='.write-', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            os.fchown(stream.fileno(), ROOT_UID, gid)
            os.fchmod(stream.fileno(), mode)
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        fsync_dir(path.parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def highest_release(catalog, installed):
    if catalog.get('channel', 'release') == 'test':
        require(
            installed.get('format') == 'homecloud-test-bundle-v1',
            'installed bundle is not TEST',
        )

        entries = catalog['entries']

        require(len(entries) <= 1, 'ambiguous TEST catalogue')

        if not entries:
            return None

        entry = entries[0]

        require(
            re.fullmatch(r'test-[a-f0-9]{40}', entry['tag']),
            'invalid TEST candidate',
        )

        if entry['tag'] == installed['tag']:
            return None

        return entry

    require(
        installed.get('format') != 'homecloud-test-bundle-v1',
        'TEST installation cannot select RELEASE',
    )

    newer = [entry for entry in catalog['entries']
             if version_key(entry['tag']) > version_key(installed['tag'])]
    return max(newer, key=lambda entry: version_key(entry['tag']), default=None)


def active_channel(config):
    channel = read_runtime_values(config).get('UPDATE_CHANNEL', 'release')
    require(channel in CATALOG_ASSETS, 'invalid installed update channel')
    require(
        channel == configured_channel(config),
        'runtime channel differs from trusted configuration',
    )
    return channel


def admit_compose(compatibility, installed, candidate, **options):
    # Preserve the signature of historical four-service signed candidates.
    # Five-service candidates require the upgraded caller capability explicitly.
    if any('preview-worker' in project.get('services', {}) for project in (installed, candidate)):
        options['preview_transition_supported'] = True
    return compatibility['check_compose'](installed, candidate, **options)


def render_release(config, deps, *, upload_receipt=None):
    # Rendered Compose carries secrets. Keep it in memory only.
    options = {} if upload_receipt is None else {'upload_receipt': upload_receipt}
    return json.loads(check_output(config, deps, compose_command(
        config, 'config', '--format', 'json', **options)))


def share_policy_values(values):
    return {key: values[key] for key in SHARE_POLICY_KEYS
            if key in values and values[key] is not None}



def staged_compose_authority(config, staged, candidate_lock):
    """Select the signed staged code, never the staged runtime as local authority."""
    root = Path(config['compose_project_dir'])
    candidate_root = Path(staged['compose_project_dir'])
    require(type(candidate_lock) is dict, 'staged Compose lacks signed candidate authority')
    identity = candidate_lock.get('manifest_sha256')
    require(type(identity) is str and HASH.fullmatch(identity),
            'invalid candidate identity for upload Compose planning')
    stage = root.parent / '.homecloud-updater' / identity
    require(root.is_absolute() and str(root) == config['compose_project_dir']
            and root.resolve(strict=True) == root and root.is_dir(),
            'invalid active deployment root for upload Compose planning')
    require(candidate_root == stage / 'repo'
            and str(candidate_root) == staged['compose_project_dir']
            and candidate_root.resolve(strict=True) == candidate_root
            and candidate_root.is_dir()
            and staged['runtime_env'] == str(stage / 'runtime.env'),
            'invalid staged deployment for upload Compose planning')
    require(config['runtime_env'] == str(CONFIG_PATH.parent / 'runtime.env')
            and config['docker_config'] == staged['docker_config']
            == str(CONFIG_PATH.parent / 'docker'),
            'unexpected upload Compose authority')
    require(configured_channel(config) == configured_channel(staged),
            'staged Compose channel differs from installation')
    # Validate both signed source lists before invoking even a read-only command.
    compose_file_paths(config)
    compose_file_paths(staged)
    return dict(staged, runtime_env=config['runtime_env'])


def external_compose_pair(config, installed_lock, candidate_authority, candidate_lock):
    before = qualified_external_compose(config, installed_lock)
    after = qualified_external_compose(candidate_authority, candidate_lock)
    require(before == after, 'approved external library configuration changed between generations')
    return before


def render_upload_compose_pair(config, deps, installed_lock, staged, candidate_lock):
    """Read-only qualification of two already signature-verified deployments."""
    authority = staged_compose_authority(config, staged, candidate_lock)

    def bindings():
        active = read_upload_lifecycle_contract(config, installed_lock)
        candidate = read_upload_lifecycle_contract(authority, candidate_lock)
        require(active == candidate, 'upload contract differs between deployments')
        external = external_compose_pair(config, installed_lock, authority, candidate_lock)
        require(external is None or external['ssd'] == active,
                'external and SSD authorities differ')
        return active, external

    receipt, external = bindings()
    require(staged.get('external_binding', external) == external,
            'approved external library configuration changed after staging')

    def render(generation):
        args = qualified_compose_command(generation, external, 'config', '--format', 'json',
                                         upload_receipt=receipt)
        result = json.loads(check_output(generation, deps, args))
        require(type(result) is dict, 'invalid upload Compose render')
        next_receipt, next_external = bindings()
        require(next_receipt == receipt, 'upload contract changed during Compose render')
        require(next_external == external, 'approved external library configuration changed during Compose render')
        return result

    installed = render(config)
    candidate = render(staged)
    staged['external_binding'] = external
    return installed, candidate, receipt


def staged_external_compose_command(config, staged, candidate_lock, *args, upload_receipt=None):
    """Recheck both signed planners for a read-only render or a signed image pull."""
    require(args == ('config', '--format', 'json')
            or (len(args) == 2 and args[0] == 'pull'
                and args[1] in ('db', 'backend', 'frontend', 'ingress', 'preview-worker')),
            'unsupported staged Compose operation')
    authority = staged_compose_authority(config, staged, candidate_lock)
    binding = external_compose_pair(config, None, authority, candidate_lock)
    require(binding is not None and binding == staged.get('external_binding'),
            'approved external library configuration changed after staging')
    return qualified_compose_command(staged, binding, *args, upload_receipt=upload_receipt)


def render_staged_release(config, deps, staged, candidate_lock, *, upload_receipt=None):
    if staged.get('external_binding') is None:
        options = {} if upload_receipt is None else {'upload_receipt': upload_receipt}
        return render_release(staged, deps, **options)
    return json.loads(check_output(staged, deps, staged_external_compose_command(
        config, staged, candidate_lock, 'config', '--format', 'json',
        upload_receipt=upload_receipt)))


def qualify_upload_compose_pair(config, deps, installed_lock, staged, candidate_lock,
                                *, share_policy_verified=False,
                                bound_rollback_admission=False,
                                share_policy_transition=None,
                                expected_pair=None):
    """Qualify the signed pair; this does not authorize SSD ON cutover."""
    installed, candidate, receipt = render_upload_compose_pair(
        config, deps, installed_lock, staged, candidate_lock)
    require(expected_pair is None
            or (installed, candidate, receipt) == expected_pair,
            'prepared Compose pair changed before compatibility')
    module = load_signed_module(staged, candidate_lock, 'update-compatibility.py')
    candidate_authority = dict(staged, runtime_env=config['runtime_env'])
    before = external_compose_pair(config, installed_lock, candidate_authority, candidate_lock)
    require(before == staged.get('external_binding'),
            'approved external library configuration changed after Compose rendering')
    if before is not None:
        previous_module = load_signed_module(config, installed_lock, 'update-compatibility.py')
        normalize_external_compose(previous_module, installed, before)
        next_worker = load_signed_module(staged, candidate_lock, 'update-worker.py')
        require(next_worker.get('EXTERNAL_PROFILE_PROTOCOL') == EXTERNAL_PROFILE_PROTOCOL,
                'candidate signed worker cannot resume external libraries')
        if external_binding_has_nfs(before):
            require(next_worker.get('EXTERNAL_NFS_PROFILE_PROTOCOL') == EXTERNAL_NFS_PROFILE_PROTOCOL,
                    'candidate signed worker cannot resume NFS read-only profiles')
        if external_binding_has_append(before):
            require(next_worker.get('EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL')==EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL
                    and next_worker.get('NFS_APPEND_RUNTIME_ENABLED') is True,
                    'candidate signed worker cannot resume NFS append profiles')
            if 'HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES' in before['append_writer'].get('environment',{}):
                require(next_worker.get('EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL')==EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL
                        and callable(next_worker.get('drive_capture_cutover'))
                        and 'AddNfsResumableCapture1792834500000' in candidate_lock.get('schema_migrations',[]),
                        'candidate signed worker cannot resume NFS capture profile')
        require_external_checkpoint_helper(load_signed_module(config, installed_lock, 'update-backup.py'),
                                           nfs=external_binding_has_nfs(before), **({'append':True} if external_binding_has_append(before) else {}))
        require_external_checkpoint_helper(load_signed_module(staged, candidate_lock, 'update-backup.py'),
                                           nfs=external_binding_has_nfs(before), **({'append':True} if external_binding_has_append(before) else {}))
    installed = normalize_external_compose(module, installed, before)
    candidate = normalize_external_compose(module, candidate, before)
    options = dict(installed_root=config['compose_project_dir'],
                   candidate_root=staged['compose_project_dir'],
                   installed_lock=installed_lock, candidate_lock=candidate_lock)
    if share_policy_verified or bound_rollback_admission or share_policy_transition is not None:
        options.update(share_policy_verified=share_policy_verified,
                       bound_rollback_admission=bound_rollback_admission)
        if share_policy_transition is not None:
            options['share_policy_transition'] = share_policy_transition
    if receipt['mode'] == 'off':
        refs = admit_compose(module, installed, candidate, **options)
    else:
        require(callable(module.get('check_upload_compose')),
                'candidate lacks signed upload Compose compatibility')
        raw = read_upload_config_bytes(Path(receipt['override']), 0o600, 16384)
        require(hashlib.sha256(raw).hexdigest() == receipt['override_sha256'],
                'upload override changed before compatibility')
        backend = json.loads(raw, object_pairs_hook=unique_upload_json)['services']['backend']
        if any('preview-worker' in p.get('services', {}) for p in (installed, candidate)):
            options['preview_transition_supported'] = True
        refs = module['check_upload_compose'](installed, candidate,
                                               upload_backend=backend, **options)
    require(read_upload_lifecycle_contract(config, installed_lock) == receipt
            and read_upload_lifecycle_contract(candidate_authority, candidate_lock) == receipt,
            'upload contract changed during compatibility')
    require(external_compose_pair(config, installed_lock, candidate_authority, candidate_lock) == before,
            'approved external library configuration changed during compatibility')
    return refs, receipt


def rendered_share_policy(project):
    environment = project['services']['backend'].get('environment', {})
    return share_policy_values(environment)


def image_supports_share_policy(config, deps, reference):
    observed = inspect_candidate_image(config, deps, reference)
    labels = observed.get('Config', {}).get('Labels') or {}
    version = labels.get(SHARE_POLICY_LABEL)
    require(version in (None, '1'), 'unsupported public share policy image version')
    return version == '1'


def live_share_policy(config, deps):
    container = check_output(config, deps, compose_command(config, 'ps', '-q', 'backend'))
    require(re.fullmatch(r'[a-f0-9]{64}', container), 'expected one running backend')
    # Keep the effective environment in memory. Report only public policy names.
    output = check_output(config, deps, docker_prefix(config) + [
        'inspect', '--format', '{{json .Config.Env}}', container,
    ])
    environment = json.loads(output)
    require(
        type(environment) is list,
        'invalid backend runtime environment',
    )

    settings = {}
    seen = set()

    for item in environment:
        require(type(item) is str, 'invalid backend runtime environment')
        key, separator, value = item.partition('=')

        if key not in SHARE_POLICY_KEYS:
            continue

        require(
            key not in seen,
            'duplicate backend share policy key',
        )
        seen.add(key)

        # Docker may retain unset Compose environment keys
        # without an equals sign in Config.Env. These keys
        # are absent from the actual process environment.
        # Explicit empty values remain subject to validation.
        if separator:
            settings[key] = value

    return settings


def read_share_policy_migration_choice(previous, candidate, raw):
    require(
        HASH.fullmatch(previous)
        and HASH.fullmatch(candidate)
        and previous != candidate,
        'invalid share policy migration identity',
    )

    path = CONFIG_PATH.parent / 'share-policy-migration.json'

    try:
        approval = read_json_root(
            path, 0o600, ROOT_GID, 4096,
        )
    except FileNotFoundError:
        raise Refusal(
            'explicit share policy migration approval required'
        ) from None

    require(
        set(approval) == {
            'format', 'previous', 'candidate',
            'runtime_sha256', 'choice',
        }
        and approval['format'] == 'homecloud-share-policy-migration-v1'
        and approval['previous'] == previous
        and approval['candidate'] == candidate
        and approval['runtime_sha256'] == hashlib.sha256(raw).hexdigest()
        and approval['choice'] in ('preserve', 'all'),
        'invalid or stale share policy migration approval',
    )

    return approval['choice']


def build_share_policy_runtime(raw, expected, target):
    require(
        raw.endswith(b'\n')
        and len(raw) <= 65536,
        'invalid source runtime environment',
    )

    before = parse_runtime_values(raw)

    require(
        share_policy_values(before) == expected,
        'source share policy changed',
    )

    require(
        type(target) is dict
        and set(target) <= set(SHARE_POLICY_KEYS)
        and 'SHARE_MIME_POLICY' in target,
        'invalid target share policy',
    )

    validate_runtime_share_policy(target)

    keys = {key.encode() for key in SHARE_POLICY_KEYS}

    output = [
        line for line in raw.splitlines(keepends=True)
        if line.partition(b'=')[0] not in keys
    ]

    for key, value in sorted(target.items()):
        require(
            type(value) is str,
            'invalid target share policy value',
        )

        encoded = (
            "'" + value + "'"
            if '$' in value or value != value.strip()
            else value
        )

        require(
            decode_share_runtime_value(key, encoded) == value,
            'invalid target runtime encoding',
        )

        output.append(
            (key + '=' + encoded + '\n').encode()
        )

    result = b''.join(output)
    after = parse_runtime_values(result)

    require(
        share_policy_values(after) == target,
        'target share policy encoding mismatch',
    )

    require(
        {k: v for k, v in before.items() if k not in SHARE_POLICY_KEYS}
        ==
        {k: v for k, v in after.items() if k not in SHARE_POLICY_KEYS},
        'migration changed unrelated runtime settings',
    )

    return result


def verify_staged_share_policy(
    config, deps, staged, candidate, installed_render,
    candidate_render, *, previous, discovery=False, upload_receipt=None,
):
    raw = read_deployment_file(env_path(config), 0o600)
    source = share_policy_values(parse_runtime_values(raw))

    require(
        source == rendered_share_policy(installed_render)
        == live_share_policy(config, deps)
        == rendered_share_policy(candidate_render),
        'public share policy differs across source, running backend and staged Compose',
    )

    previous_reference = installed_render['services']['backend']['image']
    legacy = not image_supports_share_policy(config, deps, previous_reference)

    validator = load_signed_module(
        staged, candidate, 'recovery_config.py', 'scripts',
    )

    target = source

    if legacy:
        identity = candidate['manifest_sha256']

        if discovery:
            choice = 'preserve'
            staged['share_policy_discovery_only'] = True
        else:
            choice = read_share_policy_migration_choice(
                previous, identity, raw,
            )

        staged['share_policy_transition_required'] = True

        target = validator['plan_legacy_share_policy'](
            source, choice,
        )

        staged_raw = read_deployment_file(env_path(staged), 0o600)

        migrated = build_share_policy_runtime(
            staged_raw, source, target,
        )

        write_private_file(
            env_path(staged), migrated, 0o600, ROOT_GID,
        )

        candidate_render = render_staged_release(
            config, deps, staged, candidate, upload_receipt=upload_receipt)

        if not discovery:
            staged['share_policy_approval'] = (
                previous, identity, choice,
            )
    else:
        validator['validate_share_policy'](source)

    staged_raw = read_deployment_file(env_path(staged), 0o600)

    require(
        target == rendered_share_policy(candidate_render)
        == share_policy_values(parse_runtime_values(staged_raw)),
        'prepared public share policy differs from staged Compose',
    )

    require(
        read_deployment_file(env_path(config), 0o600) == raw,
        'source runtime changed during policy staging',
    )

    staged['share_policy_source'] = source
    staged['share_policy_target'] = target
    staged['share_policy_source_sha256'] = hashlib.sha256(raw).hexdigest()
    staged['share_policy_target_sha256'] = hashlib.sha256(staged_raw).hexdigest()

    return candidate_render


def qualify_public_share_links(config, deps, staged, refs, *,
                               upload_receipt=None, candidate_lock=None):
    require(
        not staged.get('share_policy_discovery_only'),
        'discovery-only share policy cannot be activated',
    )
    source = staged.get('share_policy_source')
    if source is None:
        return

    expected = staged['share_policy_target']

    raw = read_deployment_file(env_path(config), 0o600)
    staged_raw = read_deployment_file(env_path(staged), 0o600)

    require(
        hashlib.sha256(raw).hexdigest()
        == staged['share_policy_source_sha256']
        and hashlib.sha256(staged_raw).hexdigest()
        == staged['share_policy_target_sha256'],
        'public share runtime changed after staging',
    )

    approval = staged.get('share_policy_approval')

    if approval is not None:
        previous, candidate, choice = approval
        require(
            read_share_policy_migration_choice(
                previous, candidate, raw,
            ) == choice,
            'public share migration approval changed',
        )
    reference = refs['backend']
    require(image_supports_share_policy(config, deps, reference),
            'candidate backend lacks the public share policy capability')
    project = render_staged_release(config, deps, staged, candidate_lock,
                                    upload_receipt=upload_receipt)
    service = project['services']['backend']
    require(
        source == share_policy_values(parse_runtime_values(raw))
        and expected == share_policy_values(parse_runtime_values(staged_raw))
        == rendered_share_policy(project) and service['image'] == reference,
        'public share policy changed after staging',
    )
    network = project['networks']['app_network']['name']
    require(network == project['name'] + '_app_network', 'unexpected public share preflight network')
    database = service['environment']['DATABASE_URL']
    url = urllib.parse.urlsplit(database)
    require(url.scheme == 'postgres' and url.hostname == 'db' and url.port == 5432
            and not url.query and not url.fragment, 'unexpected public share preflight database')
    environment = {**compose_env(config), **expected, 'DATABASE_URL': database,
                   'PGOPTIONS': '-c default_transaction_read_only=on'}
    command = docker_prefix(config) + [
        'run', '--rm', '--pull=never', '--platform=linux/amd64',
        '--network=' + network, '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges', '--cpus=1', '--memory=256m',
        '--user=1001:65533', '--entrypoint=node',
    ]
    for key in (*expected, 'DATABASE_URL', 'PGOPTIONS'):
        command.extend(('--env', key))
    result = deps.run(
        command + [reference, 'dist/sharing/public-share-upgrade-preflight.js'],
        env=environment, timeout=45,
    )
    require(len(result.stdout or b'') <= 65536, 'oversized public share preflight result')
    report = json.loads(result.stdout)
    require(type(report) is dict and set(report) == {'status', 'checked', 'affectedShareIds'}
            and type(report['checked']) is int and report['checked'] >= 0
            and type(report['affectedShareIds']) is list
            and len(report['affectedShareIds']) <= 10000
            and all(type(item) is int and 0 < item <= 2147483647
                    for item in report['affectedShareIds'])
            and {'compatible': 0, 'incompatible': 3, 'uncertain': 4}.get(report['status']) == result.returncode,
            'invalid public share preflight result')
    print('SHARE_POLICY_PREFLIGHT ' + canonical(report))
    require(result.returncode == 0 and not report['affectedShareIds'],
            'public share preflight refused existing links; confirm settings before retry')


def check_candidate_order(installed, candidate, channel):
    require(
        installed['format'] == candidate['format'],
        'candidate channel changed',
    )

    require(
        candidate['commit'] != installed['commit'],
        'candidate commit already installed',
    )

    if channel == 'test':
        require(
            int(candidate['ci']['run_id'])
            > int(installed['ci']['run_id']),
            'TEST publication is not newer',
        )
    else:
        require(
            version_key(candidate['tag'])
            > version_key(installed['tag']),
            'candidate is not newer',
        )


SSD_UPDATE_SOURCE_PROTOCOL = 'homecloud-ssd-update-source-v1'


SSD_RELEASE_BASELINE_PROTOCOL = 'homecloud-release-ssd-clean-v1'


def require_clean_ssd_baseline(config, verified_lock, compatibility=None):
    if compatibility is None:
        compatibility = load_signed_module(config, verified_lock, 'update-compatibility.py')
    require(compatibility.get('SSD_RELEASE_BASELINE_PROTOCOL') == SSD_RELEASE_BASELINE_PROTOCOL,
            'signed deployment lacks a clean RELEASE SSD baseline capability')


def require_ssd_release_baseline(config, verified_lock, compatibility=None):
    """Keep the historical no-profile TEST contract; RELEASE never uses it."""
    if configured_channel(config) == 'release':
        require_clean_ssd_baseline(config, verified_lock, compatibility)


def verify_ssd_update_source_protocol(config, verified_lock):
    compatibility = load_signed_module(config, verified_lock, 'update-compatibility.py')
    require(compatibility.get('SSD_UPDATE_SOURCE_PROTOCOL') == SSD_UPDATE_SOURCE_PROTOCOL,
            'signed deployment does not support SSD-on updates')
    require_ssd_release_baseline(config, verified_lock, compatibility)
    helper = load_signed_module(config, verified_lock, 'update-backup.py')
    require(helper.get('SSD_DRAIN_HANDOFF_PROTOCOL') == SSD_DRAIN_HANDOFF_PROTOCOL
            and helper.get('SSD_CHECKPOINT_TRANSACTION') == 'fenced-sql-and-journal-v1',
            'signed deployment lacks checkpoint drain capability')
    return compatibility


def require_qualified_ssd_update_source(config, deps, installed, deployment, project):
    """For an already verified signed source under the operation locks."""
    require(installed == deployment and type(deployment.get('manifest_sha256')) is str
            and HASH.fullmatch(deployment['manifest_sha256']),
            'installed and signed SSD update source differ')
    require(globals().get('__homecloud_ssd_launcher_protocol__') == SSD_LAUNCHER_PROTOCOL,
            'permanent launcher lacks SSD update protocol')
    require_bound_runtime_launcher(config, deployment)
    verify_ssd_update_source_protocol(config, deployment)
    receipt = read_upload_lifecycle_contract(config, deployment)
    require(receipt['mode'] == 'on', 'SSD update source requires ON')
    proof = qualify_upload_runtime(config, deps, deployment, project, expected_receipt=receipt)
    require(proof['manifest_sha256'] == deployment['manifest_sha256']
            and proof['upload'] == receipt, 'SSD update source runtime differs from its authority')
    return receipt


def stage_release(
    config, deps, public_der, deployment, installed, entry,
    *, discovery=False, qualified_ssd_source=None,
):
    if qualified_ssd_source is None:
        # Legacy callers retain the default OFF-only barrier.
        upload_receipt = read_upload_lifecycle_contract()
        require(upload_receipt['mode'] == 'off',
                'SSD ON: update/recovery lifecycle is not qualified')
    else:
        require(type(qualified_ssd_source) is dict and qualified_ssd_source.get('mode') == 'on',
                'invalid SSD stage authority')
        project, _ = verify_recovery_runtime(config, public_der, signed_updates=True)
        upload_receipt = require_qualified_ssd_update_source(
            config, deps, installed, deployment, project)
        require(upload_receipt == qualified_ssd_source, 'SSD stage authority changed')

    expected = entry['manifestSha256']
    channel = active_channel(config)

    valid_tag = (
        re.fullmatch(r'test-[a-f0-9]{40}', entry['tag'])
        if channel == 'test'
        else TAG.fullmatch(entry['tag'])
    )

    require(
        HASH.fullmatch(expected) and valid_tag,
        'invalid signed bundle descriptor',
    )
    work = update_work_dir(config)
    stage = work / expected
    stage.mkdir(mode=0o700, exist_ok=True)
    verify_deployment_directory(stage, evidence=True)
    staged_root = stage / 'repo'
    staged_env = stage / 'runtime.env'
    staged = dict(config, compose_project_dir=str(staged_root), runtime_env=str(staged_env))

    if not staged_root.exists():
        check_capacity([
            ('deployment-download', stage, 256 * MIB, 20000),
        ])
        # Authenticate the transport-independent bundle with the same installer
        # verifier. Never execute a file taken directly from the archive.
        bootstrap = load_signed_module(config, deployment, 'bootstrap.py')
        with tempfile.TemporaryDirectory(prefix='.download-', dir=stage) as download:
            target = Path(download) / 'repo'
            if channel == 'test':
                bootstrap['fetch_signed_test'](
                    entry['tag'], str(target), public_der,
                    expected_identity=expected,
                )
            else:
                bootstrap['fetch_signed'](
                    entry['tag'], str(target),
                    expected_identity=expected,
                )
            for directory, _, _ in os.walk(target, topdown=False):
                fsync_dir(directory)
            os.replace(target, staged_root)
            fsync_dir(stage)
    candidate, payload = verify_local_deployment(staged, deps, public_der)
    require(candidate['tag'] == entry['tag'] and candidate['manifest_sha256'] == expected
            and candidate['repository'] == REPOSITORY and candidate['commit'] != installed['commit'],
            'candidate release differs from catalogue')
    check_candidate_order(installed, candidate, channel)
    require(all(path in candidate['source_files'] for path in UPGRADE_PATHS),
            'candidate cannot continue the signed update protocol')

    for path in USER_DEPLOYMENT_PATHS:
        if path.startswith('deploy/user/systemd/'):
            require(candidate['source_files'][path] == deployment['source_files'][path],
                    'candidate requires a systemd unit migration')
    if qualified_ssd_source is not None:
        compatibility = verify_ssd_update_source_protocol(staged, candidate)
    else:
        compatibility = load_signed_module(staged, candidate, 'update-compatibility.py')
    appended = compatibility['check_migrations'](installed, candidate)
    write_private_file(staged_env, read_deployment_file(env_path(config), 0o600))
    switch_images(staged, candidate)
    rendered, next_render, prepared_upload = render_upload_compose_pair(
        config, deps, deployment, staged, candidate)
    require(prepared_upload == upload_receipt,
            'upload contract changed during staging')
    policy_verified = set(SHARE_POLICY_KEYS) <= set(next_render['services']['backend'].get('environment', {}))
    policy_options = {}

    if policy_verified:
        next_render = verify_staged_share_policy(
            config, deps, staged, candidate, rendered, next_render,
            previous=installed['manifest_sha256'],
            discovery=discovery,
            upload_receipt=upload_receipt if upload_receipt['mode'] == 'on' else None,
        )

        policy_options['share_policy_verified'] = True
        policy_options['bound_rollback_admission'] = True

        if staged.get('share_policy_transition_required') is True:
            policy_options['share_policy_transition'] = (
                staged['share_policy_source'],
                staged['share_policy_target'],
            )
    # Compatibility must consume the exact effective Compose pair
    # already checked by the share policy preparation path.
    refs, verified_upload = qualify_upload_compose_pair(
        config, deps, deployment, staged, candidate,
        expected_pair=(rendered, next_render, upload_receipt),
        **policy_options,
    )
    require(verified_upload == upload_receipt,
            'upload contract changed before stage completion')
    return candidate, payload, stage, staged, refs, appended


def docker_prefix(config):
    base = compose_command(config)
    return base[:base.index('compose')]


def inspect_candidate_image(config, deps, reference):
    args = docker_prefix(config) + ['image', 'inspect']
    output = ['--format', '{{json .}}', reference]
    try:
        value = check_output(config, deps, args + ['--platform', 'linux/amd64'] + output)
    except Refusal:
        # Older Docker versions do not support --platform for inspect.
        value = check_output(config, deps, args + output)
    return json.loads(value)


def check_image_qualification(image, artifact):
    configuration = artifact.get('config_digest')
    platform = artifact.get('platform_digest')
    require(all(type(value) is str and DIGEST.fullmatch(value)
                for value in (configuration, platform)), 'missing runtime image qualification')
    require(type(image) is dict and image.get('Os') == 'linux' and image.get('Architecture') == 'amd64',
            'candidate runtime platform differs from qualification')

    # Classic Docker reports the configuration hash as Id. The containerd
    # store can identify the selected image by its signed manifest descriptor.
    descriptor = image.get('Descriptor')
    if descriptor is not None:
        require(type(descriptor) is dict and descriptor.get('digest') == platform
                and descriptor.get('mediaType') in (
                    'application/vnd.oci.image.manifest.v1+json',
                    'application/vnd.docker.distribution.manifest.v2+json',
                ), 'candidate runtime manifest differs from qualification')
    require(image.get('Id') == configuration or (descriptor is not None and image.get('Id') == platform),
            'candidate image identity differs from qualification')


OCI_MANIFEST_TYPES = (
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
)

OCI_INDEX_TYPES = (
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
)


def runtime_qualification(lock):
    if lock.get('format') == 'homecloud-test-bundle-v1':
        return lock['runtime']

    return lock['production_qualification']['runtime']


def registry_document(deps, repository, digest, token):
    require(
        DIGEST.fullmatch(digest),
        'invalid OCI manifest digest',
    )

    status, _, payload = deps.http_get(
        'https://ghcr.io/v2/' + repository
        + '/manifests/' + digest,
        {
            'Authorization': 'Bearer ' + token,
            'Accept': ', '.join(
                OCI_MANIFEST_TYPES + OCI_INDEX_TYPES
            ),
        },
    )

    require(
        status == 200 and 0 < len(payload) <= MAX_BODY
        and 'sha256:' + hashlib.sha256(payload).hexdigest()
            == digest,
        'OCI manifest content digest mismatch',
    )

    document = json.loads(payload)

    require(
        type(document) is dict
        and document.get('schemaVersion') == 2,
        'invalid OCI manifest',
    )

    return document


def registry_image_bytes(deps, reference, artifact):
    repository, separator, digest = reference.partition('@')

    require(
        separator == '@'
        and re.fullmatch(
            r'ghcr\.io/[a-z0-9._/-]+', repository,
        )
        and DIGEST.fullmatch(digest),
        'invalid qualified registry reference',
    )

    repository = repository[len('ghcr.io/'):]

    platform = artifact['platform_digest']
    configuration = artifact['config_digest']

    require(
        DIGEST.fullmatch(platform)
        and DIGEST.fullmatch(configuration),
        'invalid signed image qualification',
    )

    status, _, payload = deps.http_get(
        'https://ghcr.io/token?service=ghcr.io&scope='
        + urllib.request.quote(
            'repository:' + repository + ':pull'
        ),
    )

    require(
        status == 200 and 0 < len(payload) <= MAX_BODY,
        'registry authorization unavailable',
    )

    token = json.loads(payload)['token']

    require(
        type(token) is str and 0 < len(token) <= 65536,
        'invalid registry authorization',
    )

    document = registry_document(
        deps, repository, digest, token,
    )

    if document.get('mediaType') in OCI_INDEX_TYPES:
        matches = [
            item for item in document['manifests']
            if item.get('platform', {}).get('os') == 'linux'
            and item.get('platform', {}).get('architecture')
                == 'amd64'
        ]

        require(
            len(matches) == 1
            and matches[0]['digest'] == platform,
            'OCI platform differs from signed qualification',
        )

        document = registry_document(
            deps, repository, platform, token,
        )
    else:
        require(
            digest == platform,
            'OCI manifest differs from signed platform',
        )

    require(
        document.get('mediaType') in OCI_MANIFEST_TYPES
        and document['config']['digest'] == configuration,
        'OCI configuration differs from signed qualification',
    )

    layers = document['layers']

    require(
        type(layers) is list and 0 < len(layers) <= 1024,
        'invalid OCI layer inventory',
    )

    total = 0

    for item in [document['config']] + layers:
        require(
            DIGEST.fullmatch(item['digest'])
            and type(item['size']) is int
            and item['size'] > 0
            and not item.get('urls'),
            'invalid OCI resource descriptor',
        )

        total += item['size']

    return total


def qualified_host_directory(path):
    path = Path(path)

    require(
        path.is_absolute(),
        'nonabsolute image storage path',
    )

    path = path.resolve(strict=True)

    info = path.stat()

    require(
        stat.S_ISDIR(info.st_mode)
        and info.st_uid == ROOT_UID
        and not info.st_mode & 0o022,
        'unqualified image storage directory',
    )

    return path


def daemon_processes(name):
    require(
        sys.platform == 'linux',
        'image storage qualification requires Linux',
    )

    result = []

    for path in Path('/proc').iterdir():
        if not path.name.isdigit():
            continue

        try:
            if (
                path.stat().st_uid == 0
                and (path / 'comm').read_text().strip() == name
            ):
                result.append(path)
        except (FileNotFoundError, ProcessLookupError):
            continue

    return result



def containerd_endpoint(dockerd):
    arguments = [
        os.fsdecode(value)
        for value in (dockerd / 'cmdline').read_bytes().split(b'\0')
        if value
    ]

    endpoints = []

    for index, value in enumerate(arguments):
        if value.startswith('--containerd='):
            endpoints.append(value.split('=', 1)[1])
        elif value == '--containerd':
            require(index + 1 < len(arguments),
                    'missing containerd endpoint')
            endpoints.append(arguments[index + 1])

    require(len(endpoints) == 1,
            'Docker containerd endpoint unavailable or ambiguous')

    endpoint = endpoints[0]
    if endpoint.startswith('unix://'):
        endpoint = endpoint[7:]

    path = Path(endpoint)

    require(path.is_absolute(),
            'nonlocal containerd endpoint')

    path = path.resolve(strict=True)
    info = path.stat()

    require(stat.S_ISSOCK(info.st_mode)
            and info.st_uid == ROOT_UID,
            'untrusted containerd socket')

    return path


def containerd_peer(endpoint):
    import socket
    import struct

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
        peer.settimeout(10)
        peer.connect(str(endpoint))

        credentials = peer.getsockopt(
            socket.SOL_SOCKET,
            socket.SO_PEERCRED,
            struct.calcsize('3i'),
        )

        pid, uid, _ = struct.unpack('3i', credentials)

    process = Path('/proc') / str(pid)

    require(uid == ROOT_UID
            and process in daemon_processes('containerd'),
            'containerd socket peer identity mismatch')

    return process


def containerd_plugin_roots(output):
    """Use live introspection exports, not open snapshot DB handles."""

    plugins = {}
    current = None
    exporting = False

    for line in output.splitlines():
        value = line.strip()

        if value.startswith('Type:'):
            current = {
                'type': value.split(':', 1)[1].strip(),
                'id': None,
                'roots': [],
                'error': False,
            }
            exporting = False

        elif current is None:
            continue

        elif value.startswith('ID:'):
            current['id'] = value.split(':', 1)[1].strip()

            identity = (current['type'], current['id'])

            require(identity not in plugins,
                    'duplicate containerd plugin identity')

            plugins[identity] = current
            exporting = False

        elif value == 'Exports:':
            exporting = True

        elif value.endswith(':') or value.startswith('Error:'):
            if value.startswith('Error:'):
                current['error'] = True
            exporting = False

        elif exporting:
            fields = value.split(None, 1)

            if len(fields) == 2 and fields[0] == 'root':
                current['roots'].append(fields[1])

    result = {}

    for role, identity in (
        ('content', ('io.containerd.content.v1', 'content')),
        ('snapshot', ('io.containerd.snapshotter.v1', 'overlayfs')),
    ):
        plugin = plugins.get(identity)

        require(plugin is not None
                and not plugin['error']
                and len(plugin['roots']) == 1,
                'containerd plugin storage export unavailable: ' + role)

        result[role] = qualified_host_directory(plugin['roots'][0])

    return result


def verify_process_storage(process, path):
    path = qualified_host_directory(path)

    host = path.stat()
    visible = (
        process / 'root' / str(path).lstrip('/')
    ).stat()

    require(
        (host.st_dev, host.st_ino)
        == (visible.st_dev, visible.st_ino),
        'containerd filesystem identity mismatch',
    )

    return path



def verify_process_metadata_file(process, path):
    root = verify_process_storage(process, path.parent)
    path = root / path.name

    actual = path.lstat()

    visible = (
        process / 'root' / str(path).lstrip('/')
    ).lstat()

    require(
        stat.S_ISREG(actual.st_mode)
        and actual.st_uid == ROOT_UID
        and actual.st_nlink == 1
        and not actual.st_mode & 0o022,
        'unsafe containerd metadata database',
    )

    require(
        (actual.st_dev, actual.st_ino)
        == (visible.st_dev, visible.st_ino),
        'containerd metadata namespace identity mismatch',
    )

    require(
        actual.st_dev == root.stat().st_dev,
        'containerd metadata database on separate filesystem',
    )

    return actual


def containerd_storage_paths(config, deps, dockerd):
    endpoint = containerd_endpoint(dockerd)
    process = containerd_peer(endpoint)

    metadata = set()

    for fd in (process / 'fd').iterdir():
        try:
            target = Path(os.readlink(fd))

            if (
                target.name != 'meta.db'
                or target.parent.name
                   != 'io.containerd.metadata.v1.bolt'
            ):
                continue

            actual = verify_process_metadata_file(
                process, target,
            )
            opened = fd.stat()

            require(
                (actual.st_dev, actual.st_ino)
                == (opened.st_dev, opened.st_ino),
                'containerd metadata identity changed',
            )

            metadata.add(
                verify_process_storage(process, target.parent)
            )

        except (FileNotFoundError, ProcessLookupError):
            continue

    require(len(metadata) == 1,
            'containerd live metadata storage unavailable')

    output = check_output(
        config, deps,
        ['/usr/bin/ctr', '--address', str(endpoint),
         'plugins', 'ls', '--detailed'],
    )

    roots = containerd_plugin_roots(output)

    content = verify_process_storage(process, roots['content'])
    snapshot = verify_process_storage(process, roots['snapshot'])
    metadata_root = next(iter(metadata))

    # Confirm the real writable subdirectories. Unsupported
    # split plugin storage must fail closed rather than guess.
    for root, children in (
        (content, ('blobs', 'blobs/sha256', 'ingest')),
        (snapshot, ('snapshots',)),
    ):
        for child in children:
            path = verify_process_storage(process, root / child)

            require(
                path.stat().st_dev == root.stat().st_dev,
                'nested containerd storage filesystem',
            )

    verify_process_metadata_file(
        process, snapshot / 'metadata.db',
    )

    # Confirm that the API still belongs to the same daemon.
    require(containerd_peer(endpoint) == process,
            'containerd daemon changed during qualification')

    return content, snapshot, metadata_root



def docker_pull_storage(config, deps):
    info = json.loads(check_output(
        config, deps,
        docker_prefix(config) + [
            'info', '--format', '{{json .}}',
        ],
    ))

    root = qualified_host_directory(info['DockerRootDir'])

    require(
        info.get('OSType') == 'linux',
        'unsupported Docker host',
    )

    daemons = daemon_processes('dockerd')

    require(
        len(daemons) == 1,
        'cannot uniquely confirm Docker daemon',
    )

    environment = (daemons[0] / 'environ').read_bytes()

    overrides = [
        item.split(b'=', 1)[1]
        for item in environment.split(b'\0')
        if item.startswith(b'DOCKER_TMPDIR=')
    ]

    require(
        len(overrides) <= 1,
        'ambiguous Docker temporary storage',
    )

    temporary = qualified_host_directory(
        os.fsdecode(overrides[0])
        if overrides and overrides[0]
        else root / 'tmp'
    )

    driver = info.get('Driver')

    if driver == 'overlay2':
        return {
            'temporary': temporary,
            'unpacked': qualified_host_directory(
                root / 'overlay2'
            ),
            'metadata': root,
        }

    driver_status = dict(info.get('DriverStatus') or [])

    require(
        driver == 'overlayfs'
        and driver_status.get('driver-type')
            == 'io.containerd.snapshotter.v1',
        'unsupported Docker image storage driver',
    )

    content, snapshots, metadata = containerd_storage_paths(
        config, deps, daemons[0],
    )

    return {
        'temporary': temporary,
        'content': content,
        'unpacked': snapshots,
        'metadata': metadata,
        'docker': root,
    }


def check_pull_capacity(config, deps, image_sizes):
    if not image_sizes:
        return

    try:
        paths = docker_pull_storage(config, deps)

        compressed = sum(image_sizes)

        require(
            compressed > 0,
            'invalid OCI capacity estimate',
        )

        # Registry descriptors describe compressed bytes.
        # Budget full downloads (even shared layers), plus a
        # conservative unpacking allowance, never cache savings.
        unpacked = max(
            8 * compressed,
            len(image_sizes) * GIB,
        )

        requirements = [
            ('docker-download', paths['temporary'],
             compressed, 4096),
            ('docker-unpack', paths['unpacked'],
             unpacked, 100000 * len(image_sizes)),
            ('docker-metadata', paths['metadata'],
             256 * MIB, 4096),
        ]

        if 'content' in paths:
            requirements.append((
                'containerd-content', paths['content'],
                compressed, 4096,
            ))

        if 'docker' in paths:
            requirements.append((
                'docker-runtime', paths['docker'],
                256 * MIB, 4096,
            ))

        check_capacity(requirements)

    except ResourceRefusal:
        raise

    except Exception:
        raise ResourceRefusal(
            'RESOURCE_CHECK_FAILED',
            'Docker/containerd image capacity not confirmed',
        ) from None


def qualify_staged_images(config, deps, lock, staged, refs):
    """Installation only: qualify all downloads before first pull."""

    runtime = runtime_qualification(lock)
    # A single digest-qualified image may supply several roles (notably
    # backend and preview-worker). Group only exact references inside this
    # synchronous qualification, never cache across operations or manifests.
    grouped = {}
    for role, reference in refs.items():
        artifact = runtime[
            'postgres' if role == 'db' else 'backend' if role == 'preview-worker' else role
        ]
        if lock.get('format') == 'homecloud-test-bundle-v1':
            require(artifact['reference'] == reference,
                    'TEST runtime reference differs from signed bundle')
        aliases = grouped.setdefault(reference, [])
        require(not aliases or aliases[0][1] == artifact,
                'conflicting signed image qualification for shared reference')
        aliases.append((role, artifact))

    pending = []
    for reference, aliases in grouped.items():
        role, artifact = aliases[0]
        try:
            observed = inspect_candidate_image(config, deps, reference)
        except Refusal:
            try:
                size = registry_image_bytes(deps, reference, artifact)
            except Exception:
                raise ResourceRefusal(
                    'RESOURCE_CHECK_FAILED',
                    'signed OCI capacity evidence unavailable',
                ) from None
            pending.append((reference, aliases, size))
        else:
            for _, expected in aliases:
                check_image_qualification(observed, expected)

    # Refusal here must precede any pull; a shared image consumes capacity
    # only once. All roles retain independent signed qualification checks.
    check_pull_capacity(config, deps, [item[2] for item in pending])
    for index, (reference, aliases, _) in enumerate(pending):
        role, _ = aliases[0]
        if index:
            # Account for actual storage consumption by prior pulls.
            check_pull_capacity(config, deps, [item[2] for item in pending[index:]])
        with timed_update_stage('PULL_IMAGE'):
            if staged.get('external_binding') is None:
                compose(staged, deps, 'pull', role)
            else:
                argv = staged_external_compose_command(config, staged, lock, 'pull', role)
                result = deps.run(argv, env=compose_env(staged), timeout=900)
                require(result.returncode == 0, 'compose failed: pull')
            observed = inspect_candidate_image(config, deps, reference)
            for _, expected in aliases:
                check_image_qualification(observed, expected)


def check_staged_postgres(config, deps, compatibility, refs, *, upload_receipt=None):
    options = {} if upload_receipt is None else {'upload_receipt': upload_receipt}
    current = render_release(config, deps, **options)['services']['db']['image']
    if current == refs['db']:
        return
    old = compose_command(config, 'exec', '-T', 'db', **options)
    marker = check_output(config, deps, old + ['sh', '-ec', 'cat "$PGDATA/PG_VERSION"'])
    version = check_output(config, deps, old + ['postgres', '--version'])
    candidate = check_output(config, deps, docker_prefix(config) + [
        'run', '--rm', '--pull=never', '--network=none', '--read-only',
        '--entrypoint', 'postgres', refs['db'], '--version',
    ])
    compatibility['check_postgres_compatibility'](marker, version, candidate)


def check_applied_history(config, deps, compatibility, lock, *, upload_receipt=None,
                          candidate_authority=None, database_container=None):
    authority = lock if candidate_authority is None else candidate_authority
    require((candidate_authority is None and database_container is None) or (
        type(candidate_authority) is dict and type(database_container) is str
        and HASH.fullmatch(database_container) and type(upload_receipt) is dict
        and upload_receipt.get('mode') == 'on'), 'invalid exact database history authority')
    if upload_receipt is not None:
        require(upload_receipt['mode'] == 'on'
                and read_upload_lifecycle_contract(config, authority) == upload_receipt,
                'SSD migration history authority changed')
    argv = (compose_command(config, 'exec', '-T', 'db', upload_receipt=upload_receipt)
            if database_container is None else docker_prefix(config) + ['exec', database_container])
    output = check_output(config, deps, argv + [
        'sh', '-ec',
        'psql -X -v ON_ERROR_STOP=1 -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" '
        '-c \'SELECT "timestamp", name FROM public.migrations ORDER BY id\'',
    ])
    compatibility['check_applied_migrations'](lock, [line.split('|') for line in output.splitlines()])
    if upload_receipt is not None:
        require(read_upload_lifecycle_contract(config, authority) == upload_receipt,
                'SSD migration history authority changed')


SSD_FORWARD_PHASES = ('DATABASE', 'APPLICATION', 'INGRESS', 'COMPLETE')


def read_bundle_journal(*, ssd_recovery=False, dispatch_only=False):
    require(not dispatch_only or ssd_recovery, 'invalid SSD journal dispatch mode')
    if not journal_exists():
        return None
    if ssd_recovery:
        raw = read_upload_config_bytes(journal_path(), 0o600, 16384)
        try:
            entry = json.loads(raw, object_pairs_hook=unique_upload_json)
        except (ValueError, RecursionError) as error:
            raise Refusal('invalid SSD journal JSON') from error
        ssd_rollback_entry_keys(entry, published=True, recovery=True,
                                dispatch_only=dispatch_only)
        rollback_names(entry['backup_id'])
        return entry
    entry = read_json_root(journal_path(), 0o600, ROOT_GID, limit=3 * MAX_BODY)
    if entry.get('format') != 'homecloud-update-bundle-v1':
        return None
    base_keys = {'format', 'candidate', 'previous', 'step', 'backup_id'}
    runtime_keys = {'runtime_sha256', 'candidate_runtime_sha256'}

    require(set(entry) in (base_keys, base_keys | runtime_keys)
            and all(
                type(entry[key]) is str and HASH.fullmatch(entry[key])
                for key in runtime_keys if key in entry
            )
            and all(type(entry[key]) is str and HASH.fullmatch(entry[key])
                    for key in ('candidate', 'previous'))
            and entry['step'] in (
                'DEPLOY', 'DATABASE', 'APPLICATION',
                'INGRESS', 'COMPLETE', 'ROLLBACK_DEPLOY',
            )
            and type(entry['backup_id']) is str
            and re.fullmatch(r'[0-9]{8}_[0-9]{6}_[a-f0-9]+', entry['backup_id']),
            'invalid bundle transaction')
    reject_ssd_rollback_evidence(entry['candidate'])
    return entry


def advance_bundle(entry, step):
    entry['step'] = step
    write_private_file(journal_path(), canonical(entry).encode(), gid=ROOT_GID)


def apply_bound_cutover_runtime(
    config, entry, *, rollback=False, verify_only=False,
):
    reject_ssd_rollback_evidence(entry['candidate'])
    directory = checkpoint_directory(entry['candidate'])

    try:
        proof = read_json_root(
            directory / ROLLBACK_PROOF,
            0o600, ROOT_GID, 4096,
        )
    except FileNotFoundError:
        require(
            'candidate_runtime_sha256' not in entry,
            'required cutover runtime proof missing',
        )
        return False

    if 'candidate_runtime_sha256' not in proof:
        require(
            'candidate_runtime_sha256' not in entry,
            'required cutover runtime binding missing',
        )
        return False

    if 'candidate_runtime_sha256' in entry:
        require(
            all(proof.get(key) == entry[key] for key in (
                'runtime_sha256', 'candidate_runtime_sha256',
            )),
            'cutover proof differs from durable journal',
        )

    require(
        set(proof) == {
            'candidate', 'previous', 'backup_id',
            'metadata_sha256', 'runtime_sha256',
            'candidate_runtime_sha256',
        }
        and all(
            proof[key] == entry[key]
            for key in ('candidate', 'previous', 'backup_id')
        )
        and all(
            type(proof[key]) is str and HASH.fullmatch(proof[key])
            for key in (
                'metadata_sha256', 'runtime_sha256',
                'candidate_runtime_sha256',
            )
        ),
        'invalid cutover runtime proof',
    )

    stage = update_work_dir(config) / entry['candidate']
    verify_deployment_directory(stage, evidence=True)

    original = read_deployment_file(
        stage / ROLLBACK_RUNTIME, 0o600,
    )

    require(
        hashlib.sha256(original).hexdigest() == proof['runtime_sha256'],
        'original cutover runtime changed',
    )

    if rollback:
        desired = original
    else:
        desired = read_deployment_file(
            stage / 'runtime.env', 0o600,
        )
        require(
            hashlib.sha256(desired).hexdigest()
            == proof['candidate_runtime_sha256'],
            'qualified candidate runtime changed',
        )

    parse_runtime_values(desired)

    current = read_deployment_file(env_path(config), 0o600)

    require(
        hashlib.sha256(current).hexdigest() in (
            proof['runtime_sha256'],
            proof['candidate_runtime_sha256'],
        ),
        'active runtime changed outside cutover',
    )

    if verify_only:
        require(current == desired, 'active runtime differs from cutover')
    elif current != desired:
        write_private_file(
            env_path(config), desired, 0o600, ROOT_GID,
        )

    return True


def require_bound_rollback_kit(
    config, deps, public_der, entry, *, pre_activation=False,
):
    reject_ssd_rollback_evidence(entry['candidate'])
    if 'candidate_runtime_sha256' not in entry:
        return

    try:
        verify_rollback_kit(
            config, deps, public_der, entry,
            pre_activation=pre_activation,
            verify_bytes=pre_activation,
        )

        current = hashlib.sha256(
            read_deployment_file(env_path(config), 0o600)
        ).hexdigest()

        require(
            current in (
                entry['runtime_sha256'],
                entry['candidate_runtime_sha256'],
            ),
            'active runtime differs from rollback evidence',
        )

        if entry['step'] != 'DEPLOY':
            require(
                current == entry['candidate_runtime_sha256'],
                'candidate runtime differs from rollback evidence',
            )

    except Exception as error:
        raise BoundRollbackRefusal(
            'mandatory rollback evidence refused'
        ) from error


def runtime_roles(config, deps):
    services = render_release(config, deps)['services']
    roles = ('db', 'backend', 'frontend', 'ingress')
    actual=set(services)
    if _APPEND_ROLE in actual:
        require(external_binding_has_append(qualified_external_compose(config)),'unqualified auxiliary writer')
        actual.remove(_APPEND_ROLE)
    require(actual in (set(roles), set(roles) | {'preview-worker'}), 'unsupported runtime service topology')
    return roles + (('preview-worker',) if 'preview-worker' in services else ())


def activate_bundle(config, deps, public_der, entry):
    """Resume only the recorded candidate after the durable cutover boundary."""
    require_bound_rollback_kit(
        config, deps, public_der, entry,
        pre_activation=True,
    )

    identity = entry['candidate']
    stage = update_work_dir(config) / identity
    verify_deployment_directory(stage, evidence=True)
    root = Path(config['compose_project_dir'])
    prior = stage / 'previous'
    pending = stage / 'repo'
    staged = dict(config, compose_project_dir=str(pending), runtime_env=str(stage / 'runtime.env'))

    if entry['step'] == 'DEPLOY':
        publish_status(identity, 'RUNNING', 'APPLY_DEPLOYMENT', deps)
        if pending.exists():
            candidate, _ = verify_local_deployment(staged, deps, public_der)
            require(candidate['manifest_sha256'] == identity, 'staged release identity changed')
            if not prior.exists():
                installed, _ = read_installed_lock()
                require(installed['manifest_sha256'] == entry['previous'], 'installed release changed')
                verify_local_deployment(config, deps, public_der)
                compose(config, deps, 'stop', '--timeout', '60', *reversed(runtime_roles(config, deps)))
                os.rename(root, prior)
                fsync_dir(root.parent)
                fsync_dir(stage)
            require(not root.exists(), 'ambiguous deployment cutover')
            os.rename(pending, root)
            fsync_dir(root.parent)
            fsync_dir(stage)

        candidate, _ = verify_local_deployment(config, deps, public_der)
        require(candidate['manifest_sha256'] == identity, 'active deployment identity changed')
        # Preserve current runtime settings. Only the two application image pins
        # live in runtime.env, the other two are in the signed deployment.
        if not apply_bound_cutover_runtime(config, entry):
            switch_images(config, candidate)

        advance_bundle(entry, 'DATABASE')

    candidate, payload = verify_local_deployment(config, deps, public_der)
    require(candidate['manifest_sha256'] == identity, 'active deployment identity changed')
    apply_bound_cutover_runtime(
        config, entry, verify_only=True,
    )

    if entry['step'] == 'DATABASE':
        compose(config, deps, 'up', '-d', '--no-build', '--pull', 'never', '--no-deps',
                '--force-recreate', '--wait', '--wait-timeout', '300', 'db')
        project = read_runtime_values(config)['COMPOSE_PROJECT_NAME']
        verify_recovery_services(config, deps, candidate, project, roles=('db',))
        advance_bundle(entry, 'APPLICATION')
    if entry['step'] == 'APPLICATION':
        publish_status(identity, 'RUNNING', 'APPLY_MIGRATIONS', deps)
        compose(config, deps, 'up', '-d', '--no-build', '--pull', 'never', '--no-deps',
                '--force-recreate', '--wait', '--wait-timeout', '300', *[r for r in runtime_roles(config, deps) if r not in ('db', 'ingress')])
        check_applied_history(config, deps, load_signed_module(config, candidate, 'update-compatibility.py'), candidate)
        advance_bundle(entry, 'INGRESS')
    if entry['step'] in ('INGRESS', 'COMPLETE'):
        require_bound_rollback_kit(
            config, deps, public_der, entry,
        )
        project = read_runtime_values(config)['COMPOSE_PROJECT_NAME']
        verify_recovery_services(config, deps, candidate, project, roles=tuple(r for r in runtime_roles(config, deps) if r != 'ingress'))
        compose(config, deps, 'up', '-d', '--no-build', '--pull', 'never', '--no-deps',
                '--wait', '--wait-timeout', '300', 'ingress')

    publish_status(identity, 'RUNNING', 'VERIFY_HEALTH', deps)
    project = read_runtime_values(config)['COMPOSE_PROJECT_NAME']
    verify_recovery_services(config, deps, candidate, project)
    smoke(config, deps, candidate)

    require_bound_rollback_kit(
        config, deps, public_der, entry,
    )

    advance_bundle(entry, 'COMPLETE')
    write_installed_lock(payload)

    if 'candidate_runtime_sha256' not in entry:
        publish_status(identity, 'INSTALLED', 'COMPLETE', deps)



FAILED_RETENTION_FORMAT = 'homecloud-failed-retention-v1'


def failed_retention_path():
    return BASE_DIR / 'status' / 'failed-retention.json'


def read_failed_retention():
    path = failed_retention_path()

    if not path.exists():
        require(
            not path.is_symlink(),
            'unsafe failed retention registry',
        )

        return {
            'format': FAILED_RETENTION_FORMAT,
            'pending': None,
            'kept': [],
            'obsolete': [],
        }

    registry = read_json_root(
        path, 0o600, ROOT_GID, MAX_BODY,
    )

    require(
        set(registry) == {
            'format', 'pending', 'kept', 'obsolete',
        }
        and registry['format'] == FAILED_RETENTION_FORMAT
        and type(registry['kept']) is list
        and len(registry['kept']) <= 3
        and type(registry['obsolete']) is list
        and len(registry['obsolete']) <= 3,
        'invalid failed retention registry',
    )

    records = registry['kept'] + registry['obsolete']

    if registry['pending'] is not None:
        records = records + [registry['pending']]

    for record in records:
        require(
            type(record) is dict
            and set(record) == {
                'candidate', 'previous', 'kind', 'name',
                'backup_id', 'verified', 'tree',
            }
            and all(
                type(record[key]) is str
                and HASH.fullmatch(record[key])
                for key in ('candidate', 'previous')
            )
            and record['candidate'] != record['previous']
            and record['kind'] in ('capture', 'rollback')
            and type(record['verified']) is bool
            and type(record['name']) is str
            and re.fullmatch(
                r'\.retained-' + record['candidate']
                + r'-(?:[a-f0-9]{16}|'
                  r'[0-9]{8}_[0-9]{6}_[a-f0-9]{8})',
                record['name'],
            )
            and type(record['tree']) is dict
            and '.' in record['tree'],
            'invalid failed checkpoint record',
        )

        if record['backup_id'] is not None:
            rollback_names(record['backup_id'])

            require(
                record['name'] ==
                    '.retained-' + record['candidate']
                    + '-' + record['backup_id'],
                'failed backup identity differs from path',
            )
        else:
            require(
                not record['verified'],
                'incomplete backup cannot be verified',
            )

    require(
        len({record['name'] for record in records})
            == len(records),
        'duplicate failed retention record',
    )

    return registry


def write_failed_retention(registry):
    write_private_file(
        failed_retention_path(),
        canonical(registry).encode(),
    )


def pending_failed_checkpoint(entry, kind):
    record = read_failed_retention()['pending']

    if record is None:
        return None

    require(
        record['candidate'] == entry['candidate']
        and record['previous'] == entry['previous']
        and record['kind'] == kind,
        'foreign pending failed checkpoint',
    )

    return record


def retain_failed_checkpoint(entry, backup_id, kind):
    """Durably register exact ownership BEFORE directory rename."""

    registry = read_failed_retention()

    root = BASE_DIR / 'checkpoints'

    verify_deployment_directory(root, evidence=True)

    source = root / entry['candidate']

    record = pending_failed_checkpoint(entry, kind)

    if record is None:
        require(
            not registry['obsolete'],
            'previous failed checkpoint cleanup incomplete',
        )

        if backup_id is not None:
            rollback_names(backup_id)

        sequence = backup_id or os.urandom(8).hex()

        name = '.retained-' + entry['candidate'] + '-' + sequence

        target = root / name

        require(
            not target.exists() and not target.is_symlink(),
            'failed checkpoint retention conflict',
        )

        verified = False

        proof = source / ROLLBACK_PROOF

        if proof.exists():
            evidence = read_json_root(
                proof, 0o600, ROOT_GID, 4096,
            )

            require(
                backup_id is not None
                and evidence['candidate'] == entry['candidate']
                and evidence['previous'] == entry['previous']
                and evidence['backup_id'] == backup_id,
                'failed checkpoint verification proof differs',
            )

            verified = True

        record = {
            'candidate': entry['candidate'],
            'previous': entry['previous'],
            'kind': kind,
            'backup_id': backup_id,
            'name': name,
            'verified': verified,
            'tree': retention_tree(source),
        }

        # The operation journal still exists. Do not remove any
        # retained data while this registration is pending.
        registry['pending'] = record

        write_failed_retention(registry)

    else:
        require(
            record['backup_id'] == backup_id,
            'pending failed backup identity changed',
        )

    target = root / record['name']

    require(
        not source.is_symlink() and not target.is_symlink(),
        'unsafe failed checkpoint path',
    )

    if source.exists():
        require(
            not target.exists()
            and retention_tree(source) == record['tree'],
            'failed checkpoint source changed',
        )

        os.rename(source, target)
        fsync_dir(root)

    else:
        require(
            target.exists(),
            'registered failed checkpoint missing',
        )

    require(
        retention_tree(target) == record['tree'],
        'retained failed checkpoint changed',
    )


def cleanup_failed_retention():
    """Only under the normal shared and local operation locks."""

    registry = read_failed_retention()

    if registry['pending'] is None and not registry['obsolete']:
        return

    require(
        not journal_exists()
        and not checkpoint_intent().exists(),
        'active operation prevents failed retention cleanup',
    )

    assert_no_foreign_operation()

    root = BASE_DIR / 'checkpoints'

    verify_deployment_directory(root, evidence=True)

    pending = registry['pending']

    if pending is not None:
        require(
            not registry['obsolete'],
            'ambiguous failed retention cleanup',
        )

        require(
            retention_tree(root / pending['name'])
                == pending['tree'],
            'pending retained checkpoint changed',
        )

        records = registry['kept'] + [pending]

        protected = {records[-1]['name']}

        complete = [
            record for record in records
            if record['backup_id'] is not None
        ]

        verified = [
            record for record in records
            if record['verified']
        ]

        if complete:
            protected.add(complete[-1]['name'])

        if verified:
            protected.add(verified[-1]['name'])

        registry['kept'] = [
            record for record in records
            if record['name'] in protected
        ]

        registry['obsolete'] = [
            record for record in records
            if record['name'] not in protected
        ]

        registry['pending'] = None

        # Publish new protected set before any deletion.
        write_failed_retention(registry)

    for record in registry['kept']:
        directory = root / record['name']

        require(
            retention_tree(directory) == record['tree'],
            'protected failed checkpoint changed',
        )

        if record['verified']:
            rollback_metadata(
                directory,
                record['previous'],
                record['backup_id'],
                verify_bytes=True,
            )

    for record in registry['obsolete']:
        remove_registered_tree(
            root / record['name'], record['tree'],
        )

    registry['obsolete'] = []

    write_failed_retention(registry)

    print('FAILED_RETENTION_CLEANUP_COMPLETE')


def retry_failed_retention_cleanup():
    try:
        cleanup_failed_retention()
    except Exception:
        print(
            'FAILED_RETENTION_CLEANUP_PENDING',
            file=sys.stderr,
        )


def retain_rolled_back_checkpoint(entry):
    retain_failed_checkpoint(
        entry, entry['backup_id'], 'rollback',
    )



def rollback_unstarted_bundle(config, deps, public_der, entry):
    """Restore the signed previous deployment without restoring user data.

    This path is permitted only before starting candidate PostgreSQL.
    The durable rollback step makes directory moves restartable.
    """
    require(
        entry['step'] in ('DEPLOY', 'ROLLBACK_DEPLOY'),
        'unsafe automatic rollback boundary',
    )

    identity = entry['candidate']
    reject_ssd_rollback_evidence(identity)
    stage = update_work_dir(config) / identity
    verify_deployment_directory(stage, evidence=True)

    root = Path(config['compose_project_dir'])
    prior = stage / 'previous'
    pending = stage / 'repo'

    installed, _ = read_installed_lock()
    require(
        installed['manifest_sha256'] == entry['previous'],
        'previous installed identity changed',
    )

    previous_root = prior if prior.exists() else root

    previous, payload = verify_local_deployment(
        dict(config, compose_project_dir=str(previous_root)),
        deps, public_der,
    )

    require(
        previous['manifest_sha256'] == entry['previous'],
        'previous deployment identity changed',
    )

    advance_bundle(entry, 'ROLLBACK_DEPLOY')
    publish_status(identity, 'RUNNING', 'ROLLBACK', deps)

    if prior.exists():
        if root.exists():
            require(
                not pending.exists(),
                'ambiguous rollback deployment layout',
            )

            candidate, _ = verify_local_deployment(
                config, deps, public_der,
            )

            require(
                candidate['manifest_sha256'] == identity,
                'unexpected active rollback deployment',
            )

            os.rename(root, pending)
            fsync_dir(root.parent)
            fsync_dir(stage)

        require(
            not root.exists(),
            'rollback destination already exists',
        )

        os.rename(prior, root)
        fsync_dir(root.parent)
        fsync_dir(stage)

    previous, payload = verify_local_deployment(
        config, deps, public_der,
    )

    require(
        previous['manifest_sha256'] == entry['previous'],
        'restored deployment identity changed',
    )

    if not apply_bound_cutover_runtime(
        config, entry, rollback=True,
    ):
        switch_images(config, previous)

    assert_runtime_identity(config, previous)

    compose(
        config, deps, 'up', '-d',
        '--no-build', '--pull', 'never', '--remove-orphans',
        '--wait', '--wait-timeout', '300',
    )

    project = read_runtime_values(config)['COMPOSE_PROJECT_NAME']
    verify_recovery_services(config, deps, previous, project)
    smoke(config, deps, previous)

    write_installed_lock(payload)

    retain_rolled_back_checkpoint(entry)

    publish_status(
        identity, 'STOP', 'ROLLBACK',
        deps, 'UPDATE_FAILED',
    )

    clear_journal()
    retry_failed_retention_cleanup()



def verify_bound_runtime_receipt(config, entry, *, rollback=False):
    key = 'runtime_sha256' if rollback else 'candidate_runtime_sha256'

    if key in entry:
        require(
            hashlib.sha256(
                read_deployment_file(env_path(config), 0o600)
            ).hexdigest() == entry[key],
            'terminal runtime differs from durable journal',
        )


def finish_bundle_safely(config, deps, public_der, entry):
    try:
        finish_completed_bundle(config, deps, public_der, entry)
    except Exception:
        if (
            'candidate_runtime_sha256' not in entry
            or not journal_exists()
        ):
            raise

        try:
            compose(config, deps, 'stop', '--timeout', '60', 'ingress')
        except Exception:
            print('UPDATE_STOP INGRESS_STOP_FAILED', file=sys.stderr)

        publish_status(
            entry['candidate'], 'MANUAL_RECOVERY_REQUIRED',
            'RECOVER', deps, 'RECOVERY_REQUIRED',
        )
        raise RecoveryRequired(
            'bound rollback qualification failed'
        ) from None


def recover_bundle(config, deps):
    entry = read_bundle_journal()
    if entry is None:
        return False
    receipt = BASE_DIR / 'status' / 'current.json'
    if receipt.exists():
        status = read_json_root(receipt, 0o640, GID, 4096)
        if status.get('status') == 'MANUAL_RECOVERY_REQUIRED':
            return True
        if (
            status.get('status') == 'STOP'
            and status.get('phase') == 'ROLLBACK'
            and status.get('manifestSha256') == entry['candidate']
            and entry['step'] == 'ROLLBACK_DEPLOY'
        ):
            installed, _ = read_installed_lock()

            require(
                installed['manifest_sha256'] == entry['previous'],
                'rollback receipt differs from installed release',
            )

            deployment, _ = verify_local_deployment(
                config, deps, load_public_key(),
            )

            require(
                deployment['manifest_sha256'] == entry['previous'],
                'rollback deployment identity changed',
            )

            assert_runtime_identity(config, installed)
            verify_bound_runtime_receipt(
                config, entry, rollback=True,
            )
            retain_rolled_back_checkpoint(entry)
            clear_journal()
            retry_failed_retention_cleanup()
            return True

        if status.get('status') == 'INSTALLED' and status.get('manifestSha256') == entry['candidate']:
            installed, _ = read_installed_lock()
            require(installed['manifest_sha256'] == entry['candidate'] and entry['step'] == 'COMPLETE',
                    'terminal bundle receipt differs from installed release')

            finish_bundle_safely(
                config, deps, load_public_key(), entry,
            )

            return True
    try:
        if entry['step'] == 'ROLLBACK_DEPLOY':
            rollback_unstarted_bundle(
                config, deps, load_public_key(), entry,
            )
        else:
            activate_bundle(
                config, deps, load_public_key(), entry,
            )
    except Exception as error:
        if (
            entry['step'] == 'DEPLOY'
            and not isinstance(error, BoundRollbackRefusal)
        ):
            try:
                rollback_unstarted_bundle(
                    config, deps, load_public_key(), entry,
                )
                return True
            except Exception:
                print(
                    'UPDATE_STOP DEPLOYMENT_ROLLBACK_FAILED',
                    file=sys.stderr,
                )

        if (
            entry['step'] in ('INGRESS', 'COMPLETE')
            or (
                'candidate_runtime_sha256' in entry
                and entry['step'] in ('DATABASE', 'APPLICATION')
            )
        ):
            try:
                compose(config, deps, 'stop', '--timeout', '60', 'ingress')
            except Refusal:
                print('UPDATE_STOP INGRESS_STOP_FAILED', file=sys.stderr)
        publish_status(entry['candidate'], 'MANUAL_RECOVERY_REQUIRED', 'RECOVER', deps, 'RECOVERY_REQUIRED')
        raise RecoveryRequired('signed bundle interrupted, checkpoint retained') from None

    if entry['step'] == 'COMPLETE':
        finish_bundle_safely(
            config, deps, load_public_key(), entry,
        )

    return True


def checkpoint_directory(identity):
    require(HASH.fullmatch(identity), 'invalid checkpoint identity')
    root = BASE_DIR / 'checkpoints'
    root.mkdir(mode=0o700, exist_ok=True)
    verify_deployment_directory(root, evidence=True)
    fsync_dir(BASE_DIR)
    directory = root / identity
    directory.mkdir(mode=0o700, exist_ok=True)
    verify_deployment_directory(directory, evidence=True)
    fsync_dir(root)
    return directory


_APPEND_HANDOFF='HOMECLOUD_ORDINARY_APPEND_GENERATION'

def append_checkpoint_generation_path(identity):
    require(type(identity) is str and HASH.fullmatch(identity),'invalid append checkpoint identity')
    return BASE_DIR/'status'/('nfs-append-checkpoint-'+identity+'.json')

def append_checkpoint_generation_record(identity,external,*,active=None):
    path=append_checkpoint_generation_path(identity);directory=append_ledger_directory()
    if active is not None:
        require(active==append_ledger_read(directory,'active.json') and active['phase']=='active' and active['authoritySha256']==external_authority_sha256(external),'NFS append checkpoint active authority changed')
        wanted={'format':'homecloud-nfs-append-checkpoint-v1','candidate':identity,'generation':active}
        raw=(canonical(wanted)+'\n').encode('ascii')
        if _nfs_profile_present(path):require(read_upload_config_bytes(path,0o600,8192)==raw,'NFS append checkpoint generation differs')
        else:write_private_file(path,raw,gid=ROOT_GID)
        return active
    raw=read_upload_config_bytes(path,0o600,8192);wanted=json.loads(raw,object_pairs_hook=unique_upload_json)
    require(type(wanted) is dict and set(wanted)=={'format','candidate','generation'} and wanted['format']=='homecloud-nfs-append-checkpoint-v1'
            and wanted['candidate']==identity and raw==(canonical(wanted)+'\n').encode('ascii'),'invalid append checkpoint generation authority')
    generation=validate_append_generation_receipt(wanted['generation'])
    require(generation['phase']=='active' and generation['authoritySha256']==external_authority_sha256(external)
            and append_ledger_read(directory,'retired-'+generation['generationId']+'.json')==dict(generation,phase='retired')
            and append_ledger_read(directory,'active.json') is None,'append checkpoint writer generation not retired')
    return generation


def drive_nfs_append_precapture_abort(base, prior, *, confirm, persist, start_writer, clear_marker, archive):
    """Small durable phase driver. confirm() proves current host authority."""
    old=validate_append_generation_receipt(base['generation'])
    require(old['phase']=='active','invalid pre-capture old generation')
    def fresh(value):
        value=validate_append_generation_receipt(value)
        require(value['phase']=='active' and value['generationId']!=old['generationId']
                and value['containerId']!=old['containerId']
                and value['sourceIdentity']==old['sourceIdentity']
                and value['authoritySha256']==old['authoritySha256'],
                'pre-capture replacement writer differs from approved source')
        return value
    marker,active=confirm()
    prepared=dict(base,phase='prepared',replacement=None)
    if prior is None:
        require(marker and active is None,'pre-capture abort requires original fenced retirement')
        persist(prepared)
        prior=prepared
    else:
        require(type(prior) is dict and prior.get('phase') in ('prepared','writer-ready')
                and set(prior)==set(prepared) and all(prior[k]==v for k,v in base.items()),
                'pre-capture abort receipt differs')
    if prior['phase']=='prepared':
        require(prior==prepared and marker,'pre-capture abort lost original inhibitor')
        if active is not None:fresh(active)
        replacement=fresh(start_writer())
        marker,observed=confirm()
        require(marker and observed==replacement,'pre-capture replacement registration changed')
        prior=dict(base,phase='writer-ready',replacement=replacement)
        persist(prior)
    replacement=fresh(prior['replacement'])
    marker,active=confirm()
    require(active==replacement,'pre-capture writer-ready receipt changed')
    if marker:clear_marker()
    marker,active=confirm()
    require(not marker and active==replacement,'pre-capture abort completion differs')
    archive()
    return True


def drive_nfs_append_empty_abort(base, prior, *, confirm, persist, archive):
    """Abort only the unacknowledged, empty pre-capture intent.

    The caller proves the exact active writer and absence of any capture,
    inhibitor or deployment transition under the existing operation locks.
    No writer is stopped, started or re-enrolled by this path.
    """
    generation=validate_append_generation_receipt(base['generation'])
    require(generation['phase']=='active','empty abort generation is not active')
    prepared=dict(base,phase='prepared')
    require(confirm()==generation,'empty abort active generation changed')
    if prior is None:
        persist(prepared)
    else:
        require(prior==prepared,'empty abort prepared receipt differs')
    require(confirm()==generation,'empty abort active generation changed before archival')
    archive()
    return True


def nfs_append_empty_precapture_abort(config,deps,descriptors,entry):
    """Explicit TEST-safe recovery after host intent, before child capture.

    The durable empty directory is not sufficient on its own. Both signed
    deployments, exact installed runtime, original registered writer, database
    migration history, physical SSD authority and admission closure must agree.
    Consume the intent by preserving it under a distinct archive name; never
    synthesize capture.json or a retired generation.
    """
    verify_ssd_rollback_locks(descriptors)
    identity=entry['candidate']
    root=Path(config['compose_project_dir'])
    stage=root.parent/'.homecloud-updater'/identity
    directory=BASE_DIR/'checkpoints'/identity
    receipt_path=BASE_DIR/'status'/('nfs-append-empty-abort-'+identity+'.json')
    retired_intent=BASE_DIR/'status'/('nfs-append-empty-aborted-intent-'+identity+'.json')
    marker=CONFIG_PATH.parent/'maintenance'/'maintenance.inhibit'
    for path in (stage,directory,receipt_path,retired_intent):
        verify_deployment_parents(path)
    for path in (stage,directory):
        verify_deployment_directory(path,evidence=True)

    def structure():
        assert_no_foreign_operation()
        require(not journal_exists() and not _nfs_profile_present(retired_intent)
                and not any(_nfs_profile_present(path) for path in
                            (BASE_DIR/'inbox'/'request.json',BASE_DIR/'status'/'archiving.json',marker))
                and not any(p.name.startswith(('.checkpoint-inhibit-','ssd-update-start.'))
                            for p in marker.parent.iterdir())
                and not any(directory.iterdir())
                and set(p.name for p in stage.iterdir())=={'repo','runtime.env'}
                and ssd_rollback_layout(root,stage)[0]=='PREVIOUS_ACTIVE',
                'empty checkpoint is not a proven pre-capture state')
    structure()
    intent,intent_raw=read_checkpoint_intent()
    require(intent==entry,'empty checkpoint intent differs')
    key=load_public_key()
    installed,payload=verify_local_deployment(config,deps,key)
    require(installed['manifest_sha256']==entry['previous']
            and read_installed_lock()==(installed,payload),'empty checkpoint installed source differs')
    staged,_=verify_local_deployment(dict(config,compose_project_dir=str(stage/'repo')),deps,key)
    require(staged['manifest_sha256']==identity,'empty checkpoint candidate source differs')
    project,runtime_hash=verify_recovery_runtime(config,key,signed_updates=True)
    upload=read_upload_lifecycle_contract(config,installed)
    require(upload==entry['upload_contract'] and upload['mode']=='on','empty checkpoint SSD authority differs')
    external=qualified_external_compose(config,installed)
    require(external_binding_has_append(external) and external['ssd']==upload,'empty checkpoint source differs')
    generation_path=append_checkpoint_generation_path(identity)
    generation_raw=read_upload_config_bytes(generation_path,0o600,8192)
    generation=json.loads(generation_raw,object_pairs_hook=unique_upload_json)
    require(type(generation) is dict and set(generation)=={'format','candidate','generation'}
            and generation['format']=='homecloud-nfs-append-checkpoint-v1'
            and generation['candidate']==identity and generation_raw==(canonical(generation)+'\n').encode('ascii'),
            'empty checkpoint writer record differs')
    old=validate_append_generation_receipt(generation['generation'])
    require(old['phase']=='active' and old['authoritySha256']==external_authority_sha256(external)
            and old['bootId']==append_boot_id(),'empty checkpoint writer authority differs')
    ledger=append_ledger_directory()
    prior_raw=read_upload_config_bytes(receipt_path,0o600,16384) if _nfs_profile_present(receipt_path) else None
    prior=json.loads(prior_raw,object_pairs_hook=unique_upload_json) if prior_raw is not None else None
    require(prior_raw is None or prior_raw==(canonical(prior)+'\n').encode('ascii'),'empty abort receipt encoding differs')
    base={'format':'homecloud-nfs-append-empty-abort-v1','candidate':identity,
          'previous':entry['previous'],'intentSha256':hashlib.sha256(intent_raw).hexdigest(),
          'generation':old}

    def confirm_status():
        status=read_json_root(BASE_DIR/'status'/'current.json',0o640,GID,4096)
        state=(status.get('status'),status.get('phase'),status.get('reasonCode'))
        require(status.get('format')==STATUS_FORMAT and status.get('manifestSha256')==identity
                and (state==('MANUAL_RECOVERY_REQUIRED','RECOVER','RECOVERY_REQUIRED')
                     or (prior_raw is not None and state==('STOP','ROLLBACK','BACKUP_FAILED'))),
                'empty checkpoint status differs')
    confirm_status()
    storage=load_ssd_restart_storage(config,installed)
    _,inventory,inventory_raw=read_upload_lifecycle_inventory()
    require(hashlib.sha256(inventory_raw).hexdigest()==upload['inventory_sha256'],'empty checkpoint inventory differs')
    preflight=load_signed_module(config,installed,'preflight.py',directory='deploy/linux')
    physical=storage['qualify_upload_physical'](inventory,preflight)
    live=qualify_upload_runtime(config,deps,installed,project,expected_receipt=upload)
    compatibility=load_signed_module(config,installed,'update-compatibility.py')
    check_applied_history(config,deps,compatibility,installed,upload_receipt=upload,
                          candidate_authority=installed,database_container=live['containers']['db']['container_id'])

    factory,confirm_runtime=bind_ssd_drain_session(config,deps,installed,project,upload)
    with ssd_update_drain(factory,confirm_runtime,timeout=120) as idle:
        def confirm():
            verify_ssd_rollback_locks(descriptors)
            structure()
            confirm_status()
            visible=read_upload_config_bytes(receipt_path,0o600,16384) if _nfs_profile_present(receipt_path) else None
            require(visible==prior_raw and read_checkpoint_intent()==(intent,intent_raw)
                    and read_upload_config_bytes(generation_path,0o600,8192)==generation_raw
                    and read_installed_lock()==(installed,payload)
                    and verify_recovery_runtime(config,key,signed_updates=True)==(project,runtime_hash)
                    and read_upload_lifecycle_inventory()[2]==inventory_raw
                    and qualified_external_compose(config,installed)==external
                    and storage['qualify_upload_physical'](inventory,preflight)==physical
                    and qualify_upload_runtime(config,deps,installed,project,expected_receipt=upload)==live,
                    'empty checkpoint runtime authority changed')
            require(append_ledger_read(ledger,'active.json')==old
                    and append_ledger_read(ledger,'retired-'+old['generationId']+'.json') is None
                    and not _nfs_profile_present(ledger/'retirement.pending.json')
                    and inspect_qualified_append_writer(config,deps,installed,project,external)['receipt']==old,
                    'empty checkpoint original writer changed')
            idle()
            return old

        def persist(value):
            nonlocal prior_raw
            require(prior_raw is None and not _nfs_profile_present(receipt_path),'empty abort receipt appeared')
            wanted=(canonical(value)+'\n').encode('ascii')
            write_private_file(receipt_path,wanted,gid=ROOT_GID)
            require(read_upload_config_bytes(receipt_path,0o600,16384)==wanted,'empty abort receipt not durable')
            prior_raw=wanted

        def archive():
            require(prior_raw is not None and read_upload_config_bytes(receipt_path,0o600,16384)==prior_raw
                    and read_checkpoint_intent()==(intent,intent_raw) and not _nfs_profile_present(retired_intent),
                    'empty abort durable evidence changed')
            # Keep RECOVER visible until the consumed intent is durably
            # archived. An interrupted STOP publication is exactly replayable.
            structure()
            require(read_checkpoint_intent()==(intent,intent_raw) and not _nfs_profile_present(retired_intent)
                    and append_ledger_read(ledger,'active.json')==old
                    and not _nfs_profile_present(ledger/'retirement.pending.json'),
                    'empty abort intent or writer changed before archival')
            idle()
            os.rename(checkpoint_intent(),retired_intent)
            fsync_dir(retired_intent.parent)
            require(read_upload_config_bytes(retired_intent,0o600,4096)==intent_raw
                    and not _nfs_profile_present(checkpoint_intent()),'empty abort intent not archived')
            publish_status(identity,'STOP','ROLLBACK',deps,'BACKUP_FAILED')

        drive_nfs_append_empty_abort(base,prior,confirm=confirm,persist=persist,archive=archive)
    return True


def replay_nfs_append_empty_terminal(config,deps,descriptors,identity):
    """Recognize the already archived empty intent after a lost reply only."""
    require(type(identity) is str and HASH.fullmatch(identity),'invalid empty abort identity')
    archived=BASE_DIR/'status'/('nfs-append-empty-aborted-intent-'+identity+'.json')
    receipt_path=BASE_DIR/'status'/('nfs-append-empty-abort-'+identity+'.json')
    if _nfs_profile_present(checkpoint_intent()) or not _nfs_profile_present(archived):
        return False
    verify_ssd_rollback_locks(descriptors);assert_no_foreign_operation()
    require(not journal_exists(),'empty abort terminal foreign journal')
    status=read_json_root(BASE_DIR/'status'/'current.json',0o640,GID,4096)
    state=(status.get('status'),status.get('phase'),status.get('reasonCode'))
    require(status.get('format')==STATUS_FORMAT and status.get('manifestSha256')==identity
            and state in (('STOP','ROLLBACK','BACKUP_FAILED'),
                          ('MANUAL_RECOVERY_REQUIRED','RECOVER','RECOVERY_REQUIRED')),
            'empty abort terminal status differs')
    intent_raw=read_upload_config_bytes(archived,0o600,4096)
    intent=json.loads(intent_raw,object_pairs_hook=unique_upload_json)
    require(type(intent) is dict and set(intent)=={'candidate','previous','upload_contract'}
            and intent['candidate']==identity and type(intent['previous']) is str
            and HASH.fullmatch(intent['previous']) and intent['previous']!=identity,
            'empty abort archived intent differs')
    receipt_raw=read_upload_config_bytes(receipt_path,0o600,16384)
    receipt=json.loads(receipt_raw,object_pairs_hook=unique_upload_json)
    require(type(receipt) is dict and set(receipt)=={'format','candidate','previous','intentSha256','generation','phase'}
            and receipt_raw==(canonical(receipt)+'\n').encode('ascii')
            and receipt['format']=='homecloud-nfs-append-empty-abort-v1'
            and receipt['candidate']==identity and receipt['previous']==intent['previous']
            and receipt['phase']=='prepared' and receipt['intentSha256']==hashlib.sha256(intent_raw).hexdigest(),
            'empty abort terminal receipt differs')
    old=validate_append_generation_receipt(receipt['generation'])
    directory=BASE_DIR/'checkpoints'/identity
    verify_deployment_parents(directory);verify_deployment_directory(directory,evidence=True)
    require(not any(directory.iterdir()),'empty abort terminal capture appeared')
    generation_raw=read_upload_config_bytes(append_checkpoint_generation_path(identity),0o600,8192)
    require(generation_raw==(canonical({'format':'homecloud-nfs-append-checkpoint-v1','candidate':identity,
             'generation':old})+'\n').encode('ascii'),'empty abort terminal writer differs')
    key=load_public_key();installed,payload=verify_local_deployment(config,deps,key)
    require(installed['manifest_sha256']==intent['previous'] and read_installed_lock()==(installed,payload),
            'empty abort terminal installed source differs')
    upload=read_upload_lifecycle_contract(config,installed)
    require(upload==intent['upload_contract'] and upload['mode']=='on','empty abort terminal SSD authority differs')
    project,_=verify_recovery_runtime(config,key,signed_updates=True)
    external=qualified_external_compose(config,installed)
    require(external_binding_has_append(external) and old['phase']=='active'
            and old['authoritySha256']==external_authority_sha256(external),'empty abort terminal NFS authority differs')
    ledger=append_ledger_directory()
    require(append_ledger_read(ledger,'active.json')==old
            and append_ledger_read(ledger,'retired-'+old['generationId']+'.json') is None
            and not _nfs_profile_present(ledger/'retirement.pending.json')
            and inspect_qualified_append_writer(config,deps,installed,project,external)['receipt']==old,
            'empty abort terminal original writer differs')
    require(read_upload_config_bytes(archived,0o600,4096)==intent_raw
            and read_upload_config_bytes(receipt_path,0o600,16384)==receipt_raw
            and not _nfs_profile_present(checkpoint_intent()),'empty abort terminal evidence changed')
    fsync_dir(archived.parent)
    if state==('MANUAL_RECOVERY_REQUIRED','RECOVER','RECOVERY_REQUIRED'):
        publish_status(identity,'STOP','ROLLBACK',deps,'BACKUP_FAILED')
    return True


def nfs_append_precapture_abort(config,deps,descriptors,entry):
    """Explicit resume of the narrow pre-stop failure: no backup or DB cutover.
    All original services must still be healthy and unchanged. Never handles
    partial capture, changed application, or unresolved NFS/SSD operations.
    """
    verify_ssd_rollback_locks(descriptors)
    identity=entry['candidate']
    root=Path(config['compose_project_dir']);stage=root.parent/'.homecloud-updater'/identity
    directory=BASE_DIR/'checkpoints'/identity
    capture_path=directory/'capture.json'
    receipt_path=BASE_DIR/'status'/('nfs-append-precapture-abort-'+identity+'.json')
    retired_intent=BASE_DIR/'status'/('nfs-append-aborted-intent-'+identity+'.json')
    marker=CONFIG_PATH.parent/'maintenance'/'maintenance.inhibit'
    for path in (stage,directory,receipt_path,retired_intent):
        verify_deployment_parents(path)
    for path in (stage,directory):
        verify_deployment_directory(path,evidence=True)
    require(not journal_exists() and not _nfs_profile_present(retired_intent)
            and not any(_nfs_profile_present(path) for path in (BASE_DIR/'inbox'/'request.json',BASE_DIR/'status'/'archiving.json'))
            and set(p.name for p in directory.iterdir())=={'capture.json'}
            and set(p.name for p in stage.iterdir())=={'repo','runtime.env'}
            and ssd_rollback_layout(root,stage)[0]=='PREVIOUS_ACTIVE',
            'pre-capture abort requires unmodified deployment and capture-only evidence')
    intent,intent_raw=read_checkpoint_intent()
    require(intent==entry,'pre-capture abort checkpoint differs')
    key=load_public_key();installed,payload=verify_local_deployment(config,deps,key)
    require(installed['manifest_sha256']==entry['previous'] and read_installed_lock()==(installed,payload),
            'pre-capture abort installed source differs')
    staged,_=verify_local_deployment(dict(config,compose_project_dir=str(stage/'repo')),deps,key)
    require(staged['manifest_sha256']==identity,'pre-capture abort candidate source differs')
    project,runtime_hash=verify_recovery_runtime(config,key,signed_updates=True)
    upload=read_upload_lifecycle_contract(config,installed)
    require(upload==entry['upload_contract'] and upload['mode']=='on','pre-capture abort SSD contract differs')
    external=qualified_external_compose(config,installed)
    require(external_binding_has_append(external) and external['ssd']==upload,'pre-capture abort source differs')
    helper=load_signed_module(config,installed,'update-backup.py')
    require_external_checkpoint_helper(helper, nfs=external_binding_has_nfs(external),append=True)
    capture_raw=read_upload_config_bytes(capture_path,0o600,4096)
    json.loads(capture_raw,object_pairs_hook=unique_upload_json)
    capture=helper['parse_capture'](capture_raw,{
        'HOMECLOUD_RECOVERY_MANIFEST_SHA256':entry['previous'],
        'HOMECLOUD_RECOVERY_RUNTIME_SHA256':runtime_hash,
        EXTERNAL_AUTHORITY_HANDOFF:external_authority_sha256(external)})
    require(capture['marker_identity'] is not None,'pre-capture abort lacks owned marker evidence')
    generation_raw=read_upload_config_bytes(append_checkpoint_generation_path(identity),0o600,8192)
    generation=json.loads(generation_raw,object_pairs_hook=unique_upload_json)
    require(type(generation) is dict and set(generation)=={'format','candidate','generation'}
            and generation['format']=='homecloud-nfs-append-checkpoint-v1'
            and generation['candidate']==identity and generation_raw==(canonical(generation)+'\n').encode('ascii'),
            'pre-capture abort writer checkpoint differs')
    old=validate_append_generation_receipt(generation['generation'])
    ledger=append_ledger_directory()
    require(old['phase']=='active' and old['authoritySha256']==external_authority_sha256(external)
            and old['bootId']==append_boot_id(),'pre-capture abort writer authority differs')
    base={'format':'homecloud-nfs-append-precapture-abort-v1','candidate':identity,
          'previous':entry['previous'],'captureSha256':hashlib.sha256(capture_raw).hexdigest(),
          'intentSha256':hashlib.sha256(intent_raw).hexdigest(),'generation':old}
    prior_raw=read_upload_config_bytes(receipt_path,0o600,16384) if _nfs_profile_present(receipt_path) else None
    prior=json.loads(prior_raw,object_pairs_hook=unique_upload_json) if prior_raw is not None else None
    require(prior_raw is None or prior_raw==(canonical(prior)+'\n').encode('ascii'),'invalid pre-capture abort receipt')
    def confirm_status():
        status=read_json_root(BASE_DIR/'status'/'current.json',0o640,GID,4096)
        state=(status.get('status'),status.get('phase'),status.get('reasonCode'))
        require(status.get('format')==STATUS_FORMAT and status.get('manifestSha256')==identity
                and (state==('MANUAL_RECOVERY_REQUIRED','RECOVER','RECOVERY_REQUIRED')
                     or (prior_raw is not None and state==('STOP','ROLLBACK','BACKUP_FAILED'))),
                'pre-capture abort status differs from owned failed update')
    confirm_status()
    storage=load_ssd_restart_storage(config,installed)
    _,inventory,inventory_raw=read_upload_lifecycle_inventory()
    require(hashlib.sha256(inventory_raw).hexdigest()==upload['inventory_sha256'],'pre-capture abort inventory differs')
    preflight=load_signed_module(config,installed,'preflight.py',directory='deploy/linux')
    physical=storage['qualify_upload_physical'](inventory,preflight)
    hdd=Path(inventory['hdd']['data']);hdd_info=hdd.lstat()
    require(hdd.resolve(strict=True)==hdd and stat.S_ISDIR(hdd_info.st_mode)
            and (hdd_info.st_uid,hdd_info.st_gid,stat.S_IMODE(hdd_info.st_mode))==(1001,65533,0o700)
            and [hdd_info.st_dev,hdd_info.st_ino]==capture['storage_identity'],'pre-capture abort HDD changed')
    compatibility=load_signed_module(config,installed,'update-compatibility.py')
    check_applied_history(config,deps,compatibility,installed,upload_receipt=upload,
          candidate_authority=installed,database_container=capture['service_identities']['db'][0])
    factory,confirm_runtime=bind_ssd_drain_session(config,deps,installed,project,upload)
    with ssd_update_drain(factory,confirm_runtime,timeout=120) as idle:
        def confirm():
            verify_ssd_rollback_locks(descriptors)
            present=_nfs_profile_present(marker)
            # Only this exact capture owns the marker; all other maintenance
            # remains blocked, including partial marker/startup publications.
            assert_no_foreign_operation(checkpoint_capture=capture if present else None)
            require(not any(p.name.startswith(('.checkpoint-inhibit-','ssd-update-start.'))
                            for p in marker.parent.iterdir()),'pre-capture abort foreign marker/lease')
            visible_receipt=read_upload_config_bytes(receipt_path,0o600,16384) if _nfs_profile_present(receipt_path) else None
            confirm_status()
            require(visible_receipt==prior_raw and not journal_exists() and read_checkpoint_intent()==(intent,intent_raw)
                    and not any(_nfs_profile_present(path) for path in (BASE_DIR/'inbox'/'request.json',BASE_DIR/'status'/'archiving.json'))
                    and set(p.name for p in directory.iterdir())=={'capture.json'}
                    and read_upload_config_bytes(capture_path,0o600,4096)==capture_raw
                    and read_upload_config_bytes(append_checkpoint_generation_path(identity),0o600,8192)==generation_raw
                    and not _nfs_profile_present(retired_intent)
                    and ssd_rollback_layout(root,stage)[0]=='PREVIOUS_ACTIVE'
                    and set(p.name for p in stage.iterdir())=={'repo','runtime.env'}
                    and verify_recovery_runtime(config,key,signed_updates=True)==(project,runtime_hash)
                    and read_installed_lock()==(installed,payload)
                    and read_upload_lifecycle_inventory()[2]==inventory_raw
                    and os.path.samestat(hdd_info,hdd.lstat())
                    and qualified_external_compose(config,installed)==external,
                    'pre-capture abort authority changed')
            require(storage['qualify_upload_physical'](inventory,preflight)==physical,
                    'pre-capture abort SSD physical authority changed')
            require(append_ledger_read(ledger,'retired-'+old['generationId']+'.json')==dict(old,phase='retired')
                    and not _nfs_profile_present(ledger/'retirement.pending.json')
                    and not check_output(config,deps,docker_prefix(config)+['ps','--all','--quiet','--no-trunc','--filter','id='+old['containerId']],timeout=10)
                    and not _nfs_profile_present(Path('/sys/fs/cgroup')/old['cgroup'].lstrip('/')),
                    'pre-capture abort retired writer not proved')
            live=qualify_upload_runtime(config,deps,installed,project,expected_receipt=upload)
            require({role:[v['container_id'],v['image_id']] for role,v in live['containers'].items()}==capture['service_identities'],
                    'pre-capture abort original services changed')
            idle()
            active=append_ledger_read(ledger,'active.json')
            if prior_raw is None:
                selector=qualified_compose_command(config,external,upload_receipt=upload)
                require(active is None and not check_output(config,deps,selector+['ps','--all','-q',_APPEND_ROLE],timeout=10)
                        and not _nfs_profile_present(_APPEND_IPC/'generation.json')
                        and not _nfs_profile_present(_APPEND_IPC/'writer.sock'),
                        'pre-capture abort found an unowned replacement writer')
            if active is not None:
                require(inspect_qualified_append_writer(config,deps,installed,project,external)['receipt']==active,
                        'pre-capture abort registered writer changed')
            return present,active
        def persist(value):
            nonlocal prior_raw
            visible=read_upload_config_bytes(receipt_path,0o600,16384) if _nfs_profile_present(receipt_path) else None
            require(visible==prior_raw,'pre-capture abort receipt changed')
            wanted=(canonical(value)+'\n').encode('ascii')
            write_private_file(receipt_path,wanted,gid=ROOT_GID)
            require(read_upload_config_bytes(receipt_path,0o600,16384)==wanted,'pre-capture abort receipt not durable')
            prior_raw=wanted
        def start_writer():
            require(confirm()[0],'pre-capture abort lost admission barrier')
            return start_registered_append_writer(config,deps,installed,project,external)
        def clear_marker():
            require(confirm()[0],'pre-capture abort inhibitor disappeared')
            fd=os.open(str(marker.parent),os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
            try:
                require(os.path.samestat(os.fstat(fd),marker.parent.lstat()),'pre-capture marker parent changed')
                verify_ssd_restart_inhibitor(marker,capture['marker_identity'],operation_id=capture['operation_id'],running=False)
                info=os.stat(marker.name,dir_fd=fd,follow_symlinks=False)
                require([info.st_dev,info.st_ino]==capture['marker_identity'],'pre-capture inhibitor changed')
                os.unlink(marker.name,dir_fd=fd);os.fsync(fd)
            finally:os.close(fd)
        def archive():
            require(not confirm()[0] and prior_raw is not None
                    and read_upload_config_bytes(receipt_path,0o600,16384)==prior_raw,
                    'pre-capture abort terminal evidence differs')
            # Preserve the exact root-owned checkpoint and generation records.
            # Only move the consumed intent to its own unique archival name.
            publish_status(identity,'STOP','ROLLBACK',deps,'BACKUP_FAILED')
            require(read_checkpoint_intent()==(intent,intent_raw) and not _nfs_profile_present(retired_intent),
                    'pre-capture abort intent changed before archival')
            os.rename(checkpoint_intent(),retired_intent);fsync_dir(retired_intent.parent)
            require(read_upload_config_bytes(retired_intent,0o600,4096)==intent_raw
                    and not _nfs_profile_present(checkpoint_intent()),'pre-capture abort intent not retired')
        drive_nfs_append_precapture_abort(base,prior,confirm=confirm,persist=persist,start_writer=start_writer,
                                          clear_marker=clear_marker,archive=archive)
    require(replay_nfs_append_precapture_terminal(config,deps,descriptors,identity),
            'pre-capture abort terminal replay unavailable')
    return True


def replay_nfs_append_precapture_terminal(config,deps,descriptors,identity):
    """Recognize only the exact completed abort; use existing signed edge checks."""
    require(type(identity) is str and HASH.fullmatch(identity),'invalid pre-capture terminal identity')
    archived=BASE_DIR/'status'/('nfs-append-aborted-intent-'+identity+'.json')
    receipt_path=BASE_DIR/'status'/('nfs-append-precapture-abort-'+identity+'.json')
    if _nfs_profile_present(checkpoint_intent()) or not _nfs_profile_present(archived):
        return False
    verify_ssd_rollback_locks(descriptors);assert_no_foreign_operation()
    require(not journal_exists(),'pre-capture terminal foreign journal')
    status=read_json_root(BASE_DIR/'status'/'current.json',0o640,GID,4096)
    require(status.get('format')==STATUS_FORMAT and status.get('manifestSha256')==identity
            and (status.get('status'),status.get('phase'),status.get('reasonCode'))==('STOP','ROLLBACK','BACKUP_FAILED'),
            'pre-capture terminal status differs')
    intent_raw=read_upload_config_bytes(archived,0o600,4096)
    intent=json.loads(intent_raw,object_pairs_hook=unique_upload_json)
    require(type(intent) is dict and set(intent)=={'candidate','previous','upload_contract'}
            and intent['candidate']==identity and type(intent['previous']) is str and HASH.fullmatch(intent['previous'])
            and intent['candidate']!=intent['previous'],'pre-capture archived intent differs')
    receipt_raw=read_upload_config_bytes(receipt_path,0o600,16384)
    receipt=json.loads(receipt_raw,object_pairs_hook=unique_upload_json)
    require(type(receipt) is dict and set(receipt)=={'format','candidate','previous','captureSha256','intentSha256','generation','phase','replacement'}
            and receipt_raw==(canonical(receipt)+'\n').encode('ascii')
            and receipt['format']=='homecloud-nfs-append-precapture-abort-v1'
            and receipt['candidate']==identity and receipt['previous']==intent['previous']
            and receipt['phase']=='writer-ready' and receipt['intentSha256']==hashlib.sha256(intent_raw).hexdigest(),
            'pre-capture terminal receipt differs')
    old=validate_append_generation_receipt(receipt['generation'])
    fresh=validate_append_generation_receipt(receipt['replacement'])
    require(old['phase']==fresh['phase']=='active' and old['generationId']!=fresh['generationId']
            and old['containerId']!=fresh['containerId'] and old['sourceIdentity']==fresh['sourceIdentity']
            and old['authoritySha256']==fresh['authoritySha256'],'pre-capture terminal writer identity differs')
    directory=BASE_DIR/'checkpoints'/identity
    verify_deployment_parents(directory);verify_deployment_directory(directory,evidence=True)
    require(set(p.name for p in directory.iterdir())=={'capture.json'},'pre-capture terminal backup evidence differs')
    capture_raw=read_upload_config_bytes(directory/'capture.json',0o600,4096)
    require(hashlib.sha256(capture_raw).hexdigest()==receipt['captureSha256'],'pre-capture terminal capture differs')
    generation_raw=read_upload_config_bytes(append_checkpoint_generation_path(identity),0o600,8192)
    require(generation_raw==(canonical({'format':'homecloud-nfs-append-checkpoint-v1','candidate':identity,'generation':old})+'\n').encode('ascii'),
            'pre-capture terminal checkpoint writer differs')
    key=load_public_key();installed,payload=verify_local_deployment(config,deps,key)
    require(installed['manifest_sha256']==intent['previous'] and read_installed_lock()==(installed,payload),
            'pre-capture terminal installed generation differs')
    upload=read_upload_lifecycle_contract(config,installed)
    require(upload==intent['upload_contract'] and upload['mode']=='on','pre-capture terminal SSD authority differs')
    project,runtime_hash=verify_recovery_runtime(config,key,signed_updates=True)
    binding=qualified_external_compose(config,installed)
    require(external_binding_has_append(binding) and binding['authority_sha256']==old['authoritySha256'],
            'pre-capture terminal external authority differs')
    helper=load_signed_module(config,installed,'update-backup.py')
    capture=helper['parse_capture'](capture_raw,{'HOMECLOUD_RECOVERY_MANIFEST_SHA256':intent['previous'],
        'HOMECLOUD_RECOVERY_RUNTIME_SHA256':runtime_hash,EXTERNAL_AUTHORITY_HANDOFF:external_authority_sha256(binding)})
    ledger=append_ledger_directory()
    require(append_ledger_read(ledger,'retired-'+old['generationId']+'.json')==dict(old,phase='retired')
            and append_ledger_read(ledger,'active.json')==fresh
            and not _nfs_profile_present(ledger/'retirement.pending.json')
            and inspect_qualified_append_writer(config,deps,installed,project,binding)['receipt']==fresh,
            'pre-capture terminal retirement/replacement differs')
    live=qualify_upload_runtime(config,deps,installed,project,expected_receipt=upload)
    require({role:[v['container_id'],v['image_id']] for role,v in live['containers'].items()}==capture['service_identities'],
            'pre-capture terminal original services changed')
    require(read_upload_config_bytes(archived,0o600,4096)==intent_raw
            and read_upload_config_bytes(receipt_path,0o600,16384)==receipt_raw
            and not _nfs_profile_present(checkpoint_intent()),'pre-capture terminal evidence changed')
    fsync_dir(archived.parent)
    # The signed archive timer retries the same gate after STOP rotation.
    # An edge refusal must not overwrite the proven terminal STOP.
    try:
        if qualified_active_site_edge(config,deps=deps) is not None:
            open_active_site_edge(config,deps,descriptors)
    except Exception:
        print('SITE_EDGE_REOPEN_DEFERRED',file=sys.stderr)
    return True


def checkpoint_call(config, public_der, deployment, installed,
                    descriptors, identity, action, *, plan=None,
                    allow_ssd_capture=False, drain_handoff=None, expected_external=None):
    upload = read_upload_lifecycle_contract(config, deployment)
    require(type(allow_ssd_capture) is bool,
            'invalid SSD checkpoint admission')
    require(drain_handoff is None or (upload['mode'] == 'on' and callable(drain_handoff)),
            'invalid SSD drain checkpoint handoff')
    if upload['mode'] == 'on':
        require(allow_ssd_capture and action == 'capture',
                'SSD checkpoint transaction is not admitted')
        require('deploy/user/update-backup.py' in deployment['source_files'],
                'SSD checkpoint requires installed signed helper')
        verify_ssd_rollback_locks(descriptors)
        require(not journal_exists(), 'existing journal prevents SSD capture')
        require(qualified_external_compose(config, deployment) == expected_external,
                'external library checkpoint authority changed before capture')
        expected = {'candidate': identity, 'previous': installed['manifest_sha256']}
        bound = {**expected, 'upload_contract': upload}
        require(identity != installed['manifest_sha256']
                and deployment['manifest_sha256'] == installed['manifest_sha256'],
                'SSD checkpoint capture intent mismatch')
        if drain_handoff is None:
            intent, intent_raw = read_checkpoint_intent()
            require(intent in (expected, bound), 'SSD checkpoint capture intent mismatch')
        else:
            require(not os.path.lexists(checkpoint_intent()),
                    'SSD drain requires no existing checkpoint intent')
    else:
        require(not allow_ssd_capture and expected_external is None, 'SSD capture requested for OFF')
        if os.path.lexists(checkpoint_intent()):
            current, _ = read_checkpoint_intent()
            require('upload_contract' not in current,
                    'SSD checkpoint cannot use legacy handoff')

    directory = checkpoint_directory(identity)
    project, fingerprint = verify_recovery_runtime(config, public_der, signed_updates=True)
    helper_config = config
    helper_lock = deployment
    if 'deploy/user/update-backup.py' not in deployment['source_files']:
        # The legacy installation remains the Docker and storage authority.
        # The one-time bridge runs only independently signed helper code.
        root = update_work_dir(config) / identity / 'repo'
        helper_config = dict(config, compose_project_dir=str(root))
        helper_lock, _ = verify_local_deployment(helper_config, Deps(), public_der)
        require(helper_lock['manifest_sha256'] == identity, 'checkpoint helper identity changed')
        config = dict(config, checkpoint_helper_root=str(root))
    backup = load_signed_module(helper_config, helper_lock, 'update-backup.py')
    if upload['mode'] == 'on':
        if expected_external is not None:
            require_external_checkpoint_helper(backup, nfs=external_binding_has_nfs(expected_external), **({'append':True} if external_binding_has_append(expected_external) else {}))
        require(backup.get('SSD_CHECKPOINT_HANDOFF')
                == 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT',
                'installed helper lacks SSD checkpoint handoff')
        require(backup.get('SSD_SIGNED_POLICY_HANDOFF') == '__homecloud_signed_recovery_config__',
                'installed helper lacks signed SSD policy handoff')
        policy = load_signed_module(helper_config, helper_lock, 'recovery_config.py', directory='scripts')
        require(callable(policy.get('validate_share_policy_snapshot'))
                and isinstance(policy.get('ConfigError'), type), 'signed SSD recovery policy unavailable')
        backup['__homecloud_signed_recovery_config__'] = policy
    with recovery_handoff_descriptors(descriptors) as inherited:
        environment = recovery_child_environment(config, {
            'project': project,
            'manifest_sha256': installed['manifest_sha256'],
        }, fingerprint, inherited)
        if plan is not None:
            environment.update({
                'HOMECLOUD_UPDATE_CAPTURE_TIMEOUT':
                    str(plan['capture_seconds']),
                'HOMECLOUD_UPDATE_HELPER_TIMEOUT':
                    str(plan['helper_seconds']),
            })

        if upload['mode'] == 'on':
            require(read_upload_lifecycle_contract(config, deployment) == upload,
                    'SSD checkpoint authority changed before handoff')
            require(environment.get(EXTERNAL_AUTHORITY_HANDOFF) == external_authority_sha256(expected_external),
                    'external library checkpoint authority changed before handoff')
            verify_ssd_rollback_locks(descriptors)
            require(not journal_exists() and not any(directory.iterdir()),
                    'SSD checkpoint capture authority changed')
            payload = canonical(bound).encode()
            if drain_handoff is None:
                require(read_checkpoint_intent() == (intent, intent_raw),
                        'SSD checkpoint capture authority changed')
                if intent != bound:
                    write_private_file(checkpoint_intent(), payload, gid=ROOT_GID)
                else:
                    payload = intent_raw
                require(read_checkpoint_intent() == (bound, payload),
                        'SSD durable checkpoint intent changed')
            verify_ssd_rollback_locks(descriptors)
            environment['HOMECLOUD_RECOVERY_UPLOAD_CONTRACT'] = canonical(upload)
            append_generation=None
            if external_binding_has_append(expected_external):
                require(drain_handoff is not None,'NFS append checkpoint requires owned live drain')
                append_generation=append_ledger_read(append_ledger_directory(),'active.json')
                require(append_generation is not None and append_generation['authoritySha256']==external_authority_sha256(expected_external),'NFS append checkpoint generation unavailable')
                environment[_APPEND_HANDOFF]=canonical(append_generation)

        if drain_handoff is None:
            return backup[action](config, inherited, environment, directory)

        require(backup.get('SSD_DRAIN_HANDOFF_PROTOCOL') == SSD_DRAIN_HANDOFF_PROTOCOL,
                'installed helper lacks SSD drain checkpoint protocol')

        def confirm(phase):
            verify_ssd_rollback_locks(descriptors)
            require(read_upload_lifecycle_contract(config, deployment) == upload
                    and not journal_exists(), 'SSD checkpoint authority changed during drain')
            require(qualified_external_compose(config, deployment) == expected_external,
                    'external library checkpoint authority changed during drain')
            drain_handoff(phase)
            if phase == 'before-intent':
                require(not os.path.lexists(checkpoint_intent()) and not any(directory.iterdir()),
                        'SSD checkpoint no longer empty')
                # This is the first durable intent; do not write when drain
                # refuses. A subsequent crash is explicitly marked SSD ON.
                write_private_file(checkpoint_intent(), payload, gid=ROOT_GID)
                if append_generation is not None:append_checkpoint_generation_record(identity,expected_external,active=append_generation)
            if phase=='writers-fenced' and append_generation is not None:
                require(append_checkpoint_generation_record(identity,expected_external)==append_generation,'NFS append checkpoint retirement changed')
            require(read_checkpoint_intent() == (bound, payload),
                    'SSD durable checkpoint intent changed')

        return backup[action](config, inherited, environment, directory, drain_handoff=confirm)


def checkpoint_intent():
    return BASE_DIR / 'status' / 'checkpoint-intent.json'


def read_checkpoint_intent():
    raw = read_upload_config_bytes(checkpoint_intent(), 0o600, 4096)
    try:
        entry = json.loads(raw, object_pairs_hook=unique_upload_json)
    except (ValueError, RecursionError) as error:
        raise Refusal('invalid checkpoint intent JSON') from error
    keys = {'candidate', 'previous'}
    require(type(entry) is dict
            and set(entry) in (keys, keys | {'upload_contract'})
            and all(type(entry[key]) is str and HASH.fullmatch(entry[key])
                    for key in keys), 'invalid checkpoint intent')
    if 'upload_contract' in entry:
        contract = entry['upload_contract']
        require(type(contract) is dict
                and set(contract) == {'mode', 'inventory_sha256', 'override',
                                      'override_sha256', 'gate_sha256'}
                and contract['mode'] == 'on'
                and all(type(contract[key]) is str and HASH.fullmatch(contract[key])
                        for key in ('inventory_sha256', 'override_sha256', 'gate_sha256'))
                and type(contract['override']) is str
                and Path(contract['override']).is_absolute()
                and str(Path(contract['override'])) == contract['override']
                and '..' not in Path(contract['override']).parts
                and Path(contract['override']).name == 'upload-ssd.compose.json'
                and entry['candidate'] != entry['previous'],
                'invalid SSD checkpoint intent')
    return entry, raw


def clear_checkpoint_intent():
    checkpoint_intent().unlink(missing_ok=True)
    fsync_dir(checkpoint_intent().parent)


def recover_checkpoint(
    config, deps, descriptors, *, resume=False
):
    if not os.path.lexists(checkpoint_intent()):
        return False
    entry, _ = read_checkpoint_intent()
    identity = entry['candidate']

    # An interrupted SSD publication must never enter legacy checkpoint
    # recovery, even when the local upload inventory has subsequently changed.
    directory = BASE_DIR / 'checkpoints' / identity
    if ('upload_contract' in entry
            or any(os.path.lexists(directory / name) for name in SSD_CHECKPOINT_FILES)):
        verify_ssd_rollback_locks(descriptors)

        status_path = BASE_DIR / 'status' / 'current.json'
        if os.path.lexists(status_path):
            status = read_json_root(status_path, 0o640, GID, 4096)
            require(status.get('manifestSha256') == identity,
                    'SSD checkpoint receipt identity changed')
            if status.get('status') == 'MANUAL_RECOVERY_REQUIRED' and not resume:
                return True

        try:
            if (resume and not journal_exists() and _nfs_profile_present(append_checkpoint_generation_path(identity))
                    and _nfs_profile_present(directory)):
                verify_deployment_parents(directory)
                verify_deployment_directory(directory,evidence=True)
                checkpoint_files=set(p.name for p in directory.iterdir())
                if not checkpoint_files:
                    return nfs_append_empty_precapture_abort(config,deps,descriptors,entry)
                if checkpoint_files=={'capture.json'}:
                    return nfs_append_precapture_abort(config,deps,descriptors,entry)
            # Durable SSD recovery is separate from the legacy activator.
            if journal_exists():
                pending = read_bundle_journal(ssd_recovery=True, dispatch_only=True)
                require(pending is not None
                        and pending['candidate'] == identity
                        and pending['previous'] == entry['previous'],
                        'SSD checkpoint and transaction differ')
                if pending['step'] in SSD_FORWARD_PHASES:
                    # Dispatching the signed worker is not operational forward
                    # admission. Never send these phases through the pre-DB
                    # rollback or the legacy installer.
                    raise RecoveryRequired('SSD post-DATABASE startup requires qualified forward recovery')
                key = load_public_key()
                verify_ssd_pre_database_recovery(
                    config, deps, key, pending, descriptors)
                if resume:
                    root = Path(config['compose_project_dir'])
                    stage = root.parent / '.homecloud-updater' / identity
                    runtime_raw = read_upload_config_bytes(
                        Path(config['runtime_env']), 0o600, 65536)
                    if (pending['step'] != 'ROLLBACK_DEPLOY'
                            or ssd_rollback_layout(root, stage)[0] != 'PREVIOUS_ACTIVE'
                            or hashlib.sha256(runtime_raw).hexdigest() != pending['runtime_sha256']):
                        pending = transition_ssd_pre_database_deployment(
                            config, deps, key, pending, descriptors, rollback=True)
                    qualify_ssd_rollback_restart(
                        config, deps, key, pending, descriptors, running=False)
                verify_ssd_rollback_locks(descriptors)
                publish_status(identity, 'MANUAL_RECOVERY_REQUIRED',
                               'RECOVER', deps, 'RECOVERY_REQUIRED')
                return True

            require('upload_contract' in entry,
                    'SSD checkpoint requires bound durable intent')

            root = Path(config['compose_project_dir'])
            stage = root.parent / '.homecloud-updater' / identity

            for path in (stage, directory):
                verify_deployment_parents(path)
                verify_deployment_directory(path, evidence=True)
                require(path.resolve(strict=True) == path,
                        'noncanonical SSD publication directory')

            require(ssd_rollback_layout(root, stage)[0] == 'PREVIOUS_ACTIVE',
                    'SSD publication requires pre-cutover layout')

            original = stage / ROLLBACK_RUNTIME
            require(os.path.lexists(original),
                    'missing retained SSD rollback runtime')

            key = load_public_key()
            previous, payload = verify_local_deployment(config, deps, key)
            require(previous['manifest_sha256'] == entry['previous']
                    and read_installed_lock() == (previous, payload),
                    'SSD publication installed authority changed')

            helper = load_signed_module(config, previous, 'update-backup.py')
            require(callable(helper.get('read_ssd_record'))
                    and helper.get('SSD_RECEIPT_FILE') == SSD_CHECKPOINT_FILES[1],
                    'SSD publication checkpoint capability unavailable')

            receipt, receipt_sha = helper['read_ssd_record'](
                directory, SSD_CHECKPOINT_FILES[1])
            require(receipt.get('format') == helper.get('SSD_RECEIPT_FORMAT'),
                    'invalid SSD publication checkpoint receipt')

            proposal = {
                'format': 'homecloud-update-bundle-v1',
                'candidate': identity,
                'previous': entry['previous'],
                'step': 'DEPLOY',
                'backup_id': receipt['backup_id'],
                'runtime_sha256': hashlib.sha256(
                    read_upload_config_bytes(original, 0o600, 65536)).hexdigest(),
                'candidate_runtime_sha256': hashlib.sha256(
                    read_upload_config_bytes(
                        stage / 'runtime.env', 0o600, 65536)).hexdigest(),
                'ssd_operation_id': receipt['operation_id'],
                'ssd_checkpoint_sha256': receipt_sha,
            }

            # This existing implementation re-authenticates both signed
            # generations, exact artifact inventory, runtime bytes and locks.
            resume_ssd_rollback_binding(
                config, deps, key, proposal, descriptors)

            require(not journal_exists(),
                    'journal appeared during SSD publication recovery')
            verify_ssd_rollback_locks(descriptors)

        except Exception as error:
            # Lost reply after archival must not erase the proven terminal STOP.
            if resume and not _nfs_profile_present(checkpoint_intent()):
                try:
                    if (replay_nfs_append_empty_terminal(config,deps,descriptors,identity)
                            or replay_nfs_append_precapture_terminal(config,deps,descriptors,identity)):
                        return True
                except Exception:
                    pass  # unproved archived authority remains manual review
            publish_status(identity, 'MANUAL_RECOVERY_REQUIRED',
                           'RECOVER', deps, 'RECOVERY_REQUIRED')
            if isinstance(error, RecoveryRequired):
                raise
            raise RecoveryRequired(
                'SSD checkpoint publication recovery refused') from error

        # A recovered proof is not live writer-fence or SQL restore
        # admission. Retain the checkpoint intent and inhibitor until
        # the complete SSD transaction path authorizes the next phase.
        publish_status(identity, 'MANUAL_RECOVERY_REQUIRED',
                       'RECOVER', deps, 'RECOVERY_REQUIRED')
        return True

    pending = read_bundle_journal()
    if pending is not None:
        require(pending['candidate'] == identity and pending['previous'] == entry['previous'],
                'checkpoint and transaction differ')
        clear_checkpoint_intent()
        return False
    status_path = BASE_DIR / 'status' / 'current.json'
    if status_path.exists():
        status = read_json_root(status_path, 0o640, GID, 4096)

        require(
            status.get('manifestSha256') == identity,
            'checkpoint receipt identity changed',
        )

        if status.get('status') == 'MANUAL_RECOVERY_REQUIRED':
            if not resume:
                return True

            publish_status(
                identity, 'RUNNING', 'RECOVER', deps,
            )
    key = load_public_key()
    installed, _ = read_installed_lock()
    deployment, _ = verify_local_deployment(config, deps, key)
    require(installed['manifest_sha256'] == entry['previous'], 'checkpoint installed identity changed')
    try:
        registered = pending_failed_checkpoint(entry, 'capture')

        if registered is not None:
            # Recovery had already succeeded before registration.
            # Finish the same rename, never create a second record.
            assert_no_foreign_operation()
            retain_failed_checkpoint(
                entry, registered['backup_id'], 'capture',
            )
            smoke(config, deps, installed)

        else:
            directory = checkpoint_directory(identity)

            if ((directory / 'checkpoint.json').exists()
                    or (directory / 'capture.json').exists()):
                receipt = checkpoint_call(
                    config, key, deployment, installed,
                    descriptors, identity, 'recover',
                )

                retain_failed_checkpoint(
                    entry, receipt['backup_id'], 'capture',
                )
            else:
                assert_no_foreign_operation()
                smoke(config, deps, installed)
        publish_status(
            identity, 'STOP', 'ROLLBACK',
            deps, 'BACKUP_FAILED',
        )
        clear_checkpoint_intent()
    except Exception:
        publish_status(identity, 'MANUAL_RECOVERY_REQUIRED', 'RECOVER', deps, 'RECOVERY_REQUIRED')
        raise RecoveryRequired('checkpoint capture interrupted') from None

    retry_failed_retention_cleanup()
    return True


def install_signed_bundle(config, deps, descriptors, identity, installed, *, ssd_forward=False):
    reason = 'DEPLOYMENT_INTEGRITY'
    try:
        key = load_public_key()
        deployment, _ = verify_local_deployment(config, deps, key)
        check_deployment_compatibility(deployment, installed)
        project, _ = verify_recovery_runtime(config, key, signed_updates=True)
        compatibility = load_signed_module(config, deployment, 'update-compatibility.py')
        if ssd_forward:
            upload = require_qualified_ssd_update_source(config, deps, installed, deployment, project)
            check_applied_history(config, deps, compatibility, installed, upload_receipt=upload)
        else:
            upload = None
            verify_recovery_services(config, deps, installed, project)
            check_applied_history(config, deps, compatibility, installed)

        reason = 'CATALOG_INVALID'
        publish_status(identity, 'RUNNING', 'FETCH_MANIFEST', deps)
        with timed_update_stage('FETCH_MANIFEST'):
            entry = highest_release(load_release_catalog(config, deps, key, deployment), installed)
        reason = 'CANDIDATE_CHANGED'
        require(entry is not None and entry['manifestSha256'] == identity, 'requested release is no longer offered')

        reason = 'INCOMPATIBLE_DEPLOYMENT'
        publish_status(identity, 'RUNNING', 'STAGE_DEPLOYMENT', deps)
        with timed_update_stage('STAGE_DEPLOYMENT'):
            candidate, _, _, staged, refs, _ = stage_release(
                config, deps, key, deployment, installed, entry,
                **({} if upload is None else {'qualified_ssd_source': upload}))
            if upload is None:
                cleanup_failed_retention()
        report_update_phase(identity, deps, 'VERIFY_IMAGES')
        with timed_update_stage('VERIFY_IMAGES'):
            qualify_staged_images(config, deps, candidate, staged, refs)
        report_update_phase(identity, deps, 'CHECK_COMPATIBILITY')
        with timed_update_stage('CHECK_COMPATIBILITY'):
            check_staged_postgres(config, deps, compatibility, refs,
                                 **({} if upload is None else {'upload_receipt': upload}))
    except Exception as error:
        if getattr(error, 'code', '') in ('INVALID_MIGRATION_HISTORY', 'MIGRATION_HISTORY_CHANGED'):
            reason = 'INCOMPATIBLE_MIGRATIONS'
        if type(error).__name__ == 'CatalogUnavailable':
            reason = 'DISCOVERY_UNAVAILABLE'
        if isinstance(error, ResourceRefusal):
            reason = error.code
            print(str(error), file=sys.stderr)
        publish_status(identity, 'STOP', 'PREPARATION', deps, reason)
        print('UPDATE_STOP ' + reason, file=sys.stderr)
        raise Refusal('signed update preparation refused') from None

    capture_and_activate(config, deps, descriptors, installed, deployment, key, candidate, staged, refs,
                         **({'ssd_forward': True} if ssd_forward else {}))



MIB = 1024 ** 2
GIB = 1024 ** 3
RESOURCE_MAX_SECONDS = 30 * 86400
RESOURCE_RESERVE_BYTES = GIB
RESOURCE_RESERVE_INODES = 1024


class ResourceRefusal(Refusal):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def disk_sample(path):
    path = Path(path).resolve(strict=True)
    require(path.is_dir(), 'resource path is not a directory')

    info = path.stat()
    capacity = os.statvfs(path)

    require(
        capacity.f_frsize > 0
        and capacity.f_bavail >= 0
        and capacity.f_files > 0
        and capacity.f_favail >= 0,
        'filesystem capacity unavailable',
    )

    return (
        info.st_dev,
        capacity.f_bavail * capacity.f_frsize,
        capacity.f_favail,
    )


def check_capacity(requirements):
    """Count free capacity once per filesystem, including bind mounts."""

    groups = {}

    for label, path, required_bytes, required_inodes in requirements:
        require(
            type(required_bytes) is int and required_bytes >= 0
            and type(required_inodes) is int and required_inodes >= 0,
            'invalid filesystem requirement',
        )

        device, available_bytes, available_inodes = disk_sample(path)

        group = groups.setdefault(device, {
            'roles': [],
            'required_bytes': RESOURCE_RESERVE_BYTES,
            'required_inodes': RESOURCE_RESERVE_INODES,
            'available_bytes': available_bytes,
            'available_inodes': available_inodes,
        })

        group['roles'].append(label)
        group['required_bytes'] += required_bytes
        group['required_inodes'] += required_inodes

        group['available_bytes'] = min(
            group['available_bytes'], available_bytes,
        )

        group['available_inodes'] = min(
            group['available_inodes'], available_inodes,
        )

    for group in groups.values():
        if (
            group['required_bytes'] > group['available_bytes']
            or group['required_inodes'] > group['available_inodes']
        ):
            raise ResourceRefusal(
                'INSUFFICIENT_DISK_SPACE',
                'roles={roles} required_bytes={required_bytes} '
                'available_bytes={available_bytes} '
                'required_inodes={required_inodes} '
                'available_inodes={available_inodes}'.format(
                    **{**group, 'roles': ','.join(group['roles'])},
                ),
            )

    return groups


def resource_duration(size, default_rate, previous=None):
    """Finite budget based on bytes and observed successful throughput."""

    require(
        type(size) is int and size >= 0
        and type(default_rate) is int and default_rate > 0,
        'invalid resource duration inputs',
    )

    rate = default_rate

    if previous is not None:
        old_bytes, elapsed_ms = previous

        require(
            type(old_bytes) is int and old_bytes > 0
            and type(elapsed_ms) is int and elapsed_ms > 0,
            'invalid measured resource history',
        )

        # At most half the previously observed throughput.
        # Never accelerate beyond the conservative initial estimate.
        measured_rate = max(1, old_bytes * 500 // elapsed_ms)
        rate = min(default_rate, measured_rate)

    seconds = 600 + (size + rate - 1) // rate

    if seconds > RESOURCE_MAX_SECONDS:
        raise ResourceRefusal(
            'RESOURCE_TIME_BUDGET_EXCEEDED',
            'estimated_seconds={} maximum_seconds={}'.format(
                seconds, RESOURCE_MAX_SECONDS,
            ),
        )

    return seconds


def resource_history_path():
    return BASE_DIR / 'status' / 'resource-history.json'


def read_resource_history():
    path = resource_history_path()

    if not path.exists():
        return None

    value = read_json_root(path, 0o600, ROOT_GID, 4096)

    require(
        set(value) == {
            'backup_bytes', 'backup_ms',
            'database_bytes', 'restore_ms',
        }
        and all(type(item) is int and item > 0
                for item in value.values()),
        'invalid update resource history',
    )

    return value


def positive_size(value):
    require(
        isinstance(value, str) and value.isdigit()
        and int(value) > 0,
        'invalid measured resource size',
    )
    return int(value)


def database_size(config, deps, *, upload_receipt=None):
    options = {} if upload_receipt is None else {'upload_receipt': upload_receipt}
    return positive_size(check_output(
        config, deps, compose_command(
            config, 'exec', '-T', 'db', 'sh', '-ec',
            'psql -X -v ON_ERROR_STOP=1 -At '
            '-U "$POSTGRES_USER" -d "$POSTGRES_DB" '
            '-c "SELECT pg_database_size(current_database())"',
            **options,
        ),
    ))


def directory_size(config, deps, path, *, inodes=False):
    path = Path(path).resolve(strict=True)
    require(path.is_dir(), 'invalid resource data directory')

    args = ['du', '--summarize', '--one-file-system']

    if inodes:
        args += ['--inodes', '--count-links']
    else:
        args += ['--apparent-size', '--block-size=1']

    output = check_output(
        config, deps, args + ['--', str(path)],
        timeout=1800,
    )

    return positive_size(output.split()[0])


def plan_update_resources(config, deps, identity, staged, *, upload_receipt=None):
    """Run after staging and pulling, before checkpoint maintenance."""

    values = read_runtime_values(config)

    storage = Path(values['HDD_STORAGE_DIR']).resolve(strict=True)
    database = Path(values['SSD_DB_DIR']).resolve(strict=True)

    deployment = Path(config['compose_project_dir'])
    stage = Path(staged['compose_project_dir']).parent

    require(
        deployment.stat().st_dev == stage.stat().st_dev,
        'deployment cutover requires the same filesystem',
    )

    docker_root = Path(check_output(
        config, deps, docker_prefix(config)
        + ['info', '--format', '{{.DockerRootDir}}'],
    ))

    require(docker_root.is_absolute(), 'invalid Docker storage root')

    docker_root = docker_root.resolve(strict=True)
    volume_root = (docker_root / 'volumes').resolve(strict=True)

    require(volume_root.is_dir(), 'Docker local volume root unavailable')

    checkpoint = checkpoint_directory(identity)

    require(
        not any(checkpoint.iterdir()),
        'checkpoint destination must be empty',
    )

    options = {} if upload_receipt is None else {'upload_receipt': upload_receipt}
    db_bytes = database_size(config, deps, **options)
    storage_bytes = directory_size(config, deps, storage)
    storage_entries = directory_size(
        config, deps, storage, inodes=True,
    )

    db_entries = directory_size(
        config, deps, database, inodes=True,
    )

    # Include metadata/header overhead for very small files.
    workload = db_bytes + storage_bytes + 2048 * storage_entries

    # No assumed compression savings.
    backup_bytes = 2 * workload + 256 * MIB
    probe_bytes = 4 * db_bytes + 256 * MIB

    groups = check_capacity([
        ('checkpoint', checkpoint, backup_bytes, 32),
        ('postgres-probe', volume_root, probe_bytes,
         2 * db_entries + 1024),
        ('database-migrations', database, db_bytes + 256 * MIB,
         db_entries + 1024),
        ('docker-runtime', docker_root, 512 * MIB, 1024),
        ('deployment', stage, 256 * MIB, 20000),
        ('user-storage', storage, 0, 0),
    ])

    history = read_resource_history()

    backup_previous = None
    restore_previous = None

    if history is not None:
        backup_previous = (
            history['backup_bytes'], history['backup_ms'],
        )
        restore_previous = (
            history['database_bytes'], history['restore_ms'],
        )

    capture_seconds = resource_duration(
        workload, MIB, backup_previous,
    )

    verification_seconds = resource_duration(
        backup_bytes, MIB, backup_previous,
    )

    restore_seconds = resource_duration(
        db_bytes, 256 * 1024, restore_previous,
    )

    print(
        'UPDATE_RESOURCE_PLAN '
        'database_bytes={} storage_bytes={} storage_entries={} '
        'capture_seconds={} restore_seconds={} filesystems={}'.format(
            db_bytes, storage_bytes, storage_entries,
            capture_seconds, restore_seconds, len(groups),
        ),
        file=sys.stderr,
    )

    helper_seconds = capture_seconds + verification_seconds * (
        3 if upload_receipt is not None else 1)
    if helper_seconds > 2 * RESOURCE_MAX_SECONDS:
        raise ResourceRefusal('RESOURCE_TIME_BUDGET_EXCEEDED',
                              'SSD checkpoint helper budget exceeds maximum')
    return {
        'database_bytes': db_bytes,
        'backup_bytes': workload,
        'capture_seconds': capture_seconds,
        'helper_seconds': helper_seconds,
        'restore_seconds': restore_seconds,
    }



ROLLBACK_PROOF = 'verified-rollback.json'
SSD_ROLLBACK_PROOF = 'ssd-rollback.json'
SSD_CHECKPOINT_FILES = ('ssd-checkpoint.intent.json', 'ssd-checkpoint.json', SSD_ROLLBACK_PROOF)
ROLLBACK_RUNTIME = 'rollback-runtime.env'
RETENTION_FORMAT = 'homecloud-update-retention-v1'


def retention_registry_path():
    return BASE_DIR / 'status' / 'rollback-retention.json'


def rollback_names(backup_id):
    require(
        type(backup_id) is str
        and re.fullmatch(
            r'[0-9]{8}_[0-9]{6}_[a-f0-9]{8}',
            backup_id,
        ),
        'invalid retained backup identity',
    )

    meta = 'homecloud_' + backup_id + '.meta'

    return {
        'db_dump': 'homecloud_db_' + backup_id + '.sql.gz',
        'storage_archive':
            'homecloud_storage_' + backup_id + '.tar.gz',
        'meta': meta,
        'meta_sha256': meta + '.sha256',
    }



def verify_rollback_artifact(path, expected_size, expected_digest):
    with timed_update_stage('CHECKPOINT_HASH', bytes_count=expected_size):
        return _verify_rollback_artifact_bytes(path, expected_size, expected_digest)


def _verify_rollback_artifact_bytes(path, expected_size, expected_digest):
    deadline = time.monotonic() + resource_duration(
        expected_size, MIB,
    )

    fd = os.open(
        path,
        os.O_RDONLY | os.O_NOFOLLOW
        | os.O_NONBLOCK | os.O_CLOEXEC,
    )

    with os.fdopen(fd, 'rb') as stream:
        before = os.fstat(stream.fileno())

        require(
            stat.S_ISREG(before.st_mode)
            and before.st_uid == ROOT_UID
            and before.st_nlink == 1
            and stat.S_IMODE(before.st_mode) == 0o600
            and before.st_size == expected_size,
            'unsafe retained backup artifact',
        )

        digest = hashlib.sha256()
        total = 0

        while True:
            require(
                time.monotonic() <= deadline,
                'retained backup verification time exceeded',
            )

            block = stream.read(MIB)

            if not block:
                break

            total += len(block)

            require(
                total <= expected_size,
                'retained backup size changed',
            )

            digest.update(block)

        after = os.fstat(stream.fileno())
        visible = path.lstat()

        def fingerprint(info):
            return (
                info.st_dev,
                info.st_ino,
                info.st_size,
                info.st_mtime_ns,
                info.st_ctime_ns,
                info.st_uid,
                info.st_mode,
                info.st_nlink,
            )

        require(
            fingerprint(before) == fingerprint(after)
            and fingerprint(after) == fingerprint(visible)
            and total == expected_size
            and digest.hexdigest() == expected_digest,
            'retained backup content integrity mismatch',
        )


def rollback_metadata(
    directory, previous, backup_id, *, verify_bytes=False,
    runtime=None,
):
    reject_ssd_checkpoint_files(directory)
    receipt = read_json_root(
        directory / 'checkpoint.json',
        0o600, ROOT_GID, 4096,
    )

    require(
        receipt.get('format') == 'homecloud-update-checkpoint-v1'
        and receipt.get('installed_manifest_sha256') == previous
        and receipt.get('backup_id') == backup_id,
        'retained backup receipt identity mismatch',
    )
    return verify_rollback_metadata(directory, previous, backup_id,
                                    verify_bytes=verify_bytes, runtime=runtime)


def verify_rollback_metadata(directory, previous, backup_id, *,
                             verify_bytes=False, runtime=None):
    # Internal artifact validator; caller must separately authenticate receipt.
    names = rollback_names(backup_id)
    payload = read_deployment_file(
        directory / names['meta'], 0o600,
    )

    digest = hashlib.sha256(payload).hexdigest()

    sidecar = read_deployment_file(
        directory / names['meta_sha256'], 0o600,
    )

    require(
        sidecar == (
            digest + '  ' + names['meta'] + '\n'
        ).encode(),
        'retained backup metadata checksum mismatch',
    )

    metadata = json.loads(payload)

    require(
        metadata.get('backup_id') == backup_id
        and metadata.get('format_version') in ('1', '2')
        and metadata.get('app_version') == 'manifest:' + previous,
        'retained backup manifest mismatch',
    )

    if metadata['format_version'] == '1':
        require('share_policy' not in metadata,
                'unexpected legacy rollback policy')
    else:
        policy = metadata.get('share_policy')
        require(
            type(policy) is dict
            and set(policy) == {'version', 'configuration'}
            and type(policy['version']) is int
            and policy['version'] in (0, 1)
            and type(policy['configuration']) is dict
            and set(policy['configuration']) <= set(SHARE_POLICY_KEYS)
            and all(type(value) is str
                    for value in policy['configuration'].values()),
            'invalid retained backup share policy',
        )
        require(
            policy['version'] != 0
            or not ({'SHARE_MIME_POLICY', 'MAX_PUBLIC_ARCHIVE_BYTES'}
                    & set(policy['configuration'])),
            'unsupported legacy rollback policy',
        )
        if runtime is not None:
            require(
                policy['configuration'] ==
                share_policy_values(parse_runtime_values(runtime)),
                'rollback runtime share policy mismatch',
            )

    for role in ('db_dump', 'storage_archive'):
        path = directory / names[role]
        info = path.lstat()

        require(
            stat.S_ISREG(info.st_mode)
            and info.st_uid == ROOT_UID
            and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == 0o600
            and info.st_size > 0
            and metadata.get(role) == names[role]
            and metadata.get(role + '_size') == info.st_size
            and type(metadata.get(role + '_sha256')) is str
            and HASH.fullmatch(metadata[role + '_sha256']),
            'retained backup artifact changed',
        )

        if verify_bytes:
            verify_rollback_artifact(
                path,
                metadata[role + '_size'],
                metadata[role + '_sha256'],
            )

    return digest


def reject_ssd_rollback_evidence(identity):
    """Legacy operation paths must not consume SSD evidence, even if partial."""
    require(type(identity) is str and HASH.fullmatch(identity),
            'invalid rollback identity')
    directory = BASE_DIR / 'checkpoints' / identity
    reject_ssd_checkpoint_files(directory)


def reject_ssd_checkpoint_files(directory):
    for name in SSD_CHECKPOINT_FILES:
        try:
            (Path(directory) / name).lstat()
        except FileNotFoundError:
            continue
        raise Refusal('SSD checkpoint requires qualified rollback')


def read_ssd_startup_binding(config, verified_lock):
    """Bind the always-mounted backend gate to the optional SSD contract."""
    contract = read_upload_lifecycle_contract(config, verified_lock)
    require(contract['mode'] == 'on', 'SSD rollback requires ON inventory')
    root, inventory, raw = read_upload_lifecycle_inventory()
    require(hashlib.sha256(raw).hexdigest() == contract['inventory_sha256'],
            'SSD rollback inventory changed')
    preflight = load_signed_module(config, verified_lock, 'preflight.py',
                                   directory='deploy/linux')
    require(callable(preflight.get('startup_gate_bytes')),
            'SSD rollback generation lacks mandatory startup authority')
    try:
        expected = preflight['startup_gate_bytes'](
            'backend', inventory['hdd'], 1001, 65533,
            upload_uuid=inventory['upload']['uuid'])
        gate = read_upload_config_bytes(root / 'startup-backend.gate', 0o644, 16384)
        require(gate == expected, 'SSD rollback mandatory startup gate mismatch')
    except (OSError, KeyError, TypeError, ValueError, preflight['Refusal']) as error:
        raise Refusal('SSD rollback mandatory startup authority refused') from error
    require(read_upload_lifecycle_contract(config, verified_lock) == contract
            and read_upload_config_bytes(root / 'startup-backend.gate', 0o644, 16384) == gate,
            'SSD rollback authority changed')
    return {'upload_contract': contract, 'startup_gate_sha256': hashlib.sha256(gate).hexdigest(),
            'upload_device': {key: inventory['upload'][key]
                              for key in ('uuid', 'mount_source', 'filesystem_type')}}


def verify_ssd_rollback_locks(descriptors):
    """Borrow both already held OFDs, never create or acquire missing locks."""
    require(type(descriptors) in (tuple, list) and len(descriptors) == 2
            and all(type(fd) is int and fd >= 3 for fd in descriptors)
            and descriptors[0] != descriptors[1], 'invalid SSD rollback descriptors')
    paths = (CONFIG_PATH.parent / 'maintenance' / 'release-operation.lock',
             BASE_DIR / 'status' / 'install.lock')
    for path, fd in zip(paths, descriptors):
        verify_deployment_parents(path)
        opened, visible = os.fstat(fd), path.lstat()
        require(stat.S_ISREG(opened.st_mode) and os.path.samestat(opened, visible)
                and (opened.st_uid, opened.st_gid, stat.S_IMODE(opened.st_mode), opened.st_nlink)
                    == (ROOT_UID, ROOT_GID, 0o600, 1), 'invalid SSD rollback lock')
        contender = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            require(os.path.samestat(os.fstat(contender), opened), 'SSD rollback lock changed')
            try:
                fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as error:
                if error.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                    raise
            else:
                raise Refusal('SSD rollback lock is not held')
            # A foreign holder cannot authorize this descriptor.
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(os.path.samestat(os.fstat(fd), path.lstat()), 'SSD rollback lock changed')
        finally:
            os.close(contender)


def ssd_rollback_layout(root, stage):
    """Only the three crash-restartable layouts before database activation."""
    found = []
    for path in (root, stage / 'repo', stage / 'previous'):
        try:
            path.lstat()
        except FileNotFoundError:
            found.append(False)
            continue
        verify_deployment_parents(path)
        verify_deployment_directory(path)
        require(path.resolve(strict=True) == path, 'noncanonical SSD rollback layout')
        found.append(True)
    layouts = {(True, True, False): ('PREVIOUS_ACTIVE', root, stage / 'repo'),
               (False, True, True): ('PREVIOUS_MOVED', stage / 'previous', stage / 'repo'),
               (True, False, True): ('CANDIDATE_ACTIVE', stage / 'previous', root)}
    require(tuple(found) in layouts, 'ambiguous SSD rollback layout')
    return layouts[tuple(found)]


def ssd_rollback_entry_keys(entry, *, published, recovery=False, dispatch_only=False):
    require(not dispatch_only or (published and recovery),
            'invalid SSD journal dispatch admission')
    steps = ('DEPLOY', 'ROLLBACK_DEPLOY') if recovery else ('DEPLOY',)
    if dispatch_only:
        # Selecting signed code is not admission to roll back or start it.
        steps += SSD_FORWARD_PHASES
    keys = {'format', 'candidate', 'previous', 'step', 'backup_id', 'runtime_sha256',
            'candidate_runtime_sha256', 'ssd_operation_id', 'ssd_checkpoint_sha256'}
    require(type(entry) is dict and set(entry) == keys | ({'ssd_rollback_sha256'} if published else set())
            and entry['format'] == 'homecloud-update-bundle-v1'
            and entry['step'] in steps
            and all(type(entry[key]) is str and HASH.fullmatch(entry[key])
                    for key in set(entry) - {'format', 'step', 'backup_id'})
            and entry['candidate'] != entry['previous'], 'invalid SSD rollback transaction')
    return keys


def inspect_ssd_rollback_binding(config, deps, public_der, entry, descriptors, *,
                                 published, recovery=False, retained_runtime=False,
                                 forward=False, finalizing=False, retired=False):
    """Historical capture validation, not live restore or restart permission."""
    require(not retained_runtime or (not published and not recovery),
            'invalid SSD rollback preparation state')
    require(type(forward) is bool and (not forward or (published and recovery
            and type(entry) is dict and entry.get('step') in SSD_FORWARD_PHASES)),
            'invalid SSD forward proof state')
    require(type(finalizing) is bool and type(retired) is bool
            and (not retired or finalizing)
            and (not finalizing or (forward and entry['step'] == 'COMPLETE'
                 and os.path.lexists(ssd_terminal_receipt_path(entry)))),
            'invalid SSD terminal historical proof state')
    keys = ssd_rollback_entry_keys(entry, published=published, recovery=recovery,
                                  dispatch_only=forward)
    entry = dict(entry)
    names = rollback_names(entry['backup_id'])
    verify_ssd_rollback_locks(descriptors)
    journal = ssd_retired_journal_path(entry) if retired else journal_path()
    def journal_authority():
        if retired:
            require(not journal_exists(), 'active journal conflicts with retired SSD journal')
        verify_deployment_parents(journal)
        raw = read_upload_config_bytes(journal, 0o600, 16384)
        require(json.loads(raw, object_pairs_hook=unique_upload_json) == entry,
                'SSD rollback durable journal mismatch')
        return raw
    journal_raw = None
    if recovery:
        require(published, 'SSD rollback recovery requires published evidence')
        journal_raw = journal_authority()
    expected_intent = {key: entry[key] for key in ('candidate', 'previous')}
    def checkpoint_authority():
        observed, raw = read_checkpoint_intent()
        require(set(observed) == set(expected_intent) | {'upload_contract'}
                and all(observed[key] == value for key, value in expected_intent.items()),
                'SSD rollback checkpoint intent mismatch')
        return raw
    checkpoint_raw = checkpoint_authority()
    root = Path(config['compose_project_dir'])
    stage = root.parent / '.homecloud-updater' / entry['candidate']
    directory = BASE_DIR / 'checkpoints' / entry['candidate']
    for path in (stage, directory):
        verify_deployment_parents(path)
        verify_deployment_directory(path, evidence=True)
        require(path.resolve(strict=True) == path, 'noncanonical SSD rollback directory')
    layout = ssd_rollback_layout(root, stage)
    require(recovery or layout[0] == 'PREVIOUS_ACTIVE', 'SSD rollback requires pre-cutover layout')
    require(not forward or layout[0] == 'CANDIDATE_ACTIVE',
            'SSD forward proof requires active candidate deployment')
    _, previous_root, candidate_root = layout
    previous_authority = dict(config, compose_project_dir=str(previous_root))
    original_path = (stage / ROLLBACK_RUNTIME if published or retained_runtime
                     else Path(config['runtime_env']))
    previous_config = dict(previous_authority, runtime_env=str(original_path))
    staged = dict(config, compose_project_dir=str(candidate_root), runtime_env=str(stage / 'runtime.env'))
    candidate_authority = dict(staged, runtime_env=config['runtime_env'])
    stage_names = {'runtime.env'} | ({ROLLBACK_RUNTIME} if published or retained_runtime else set())
    stage_names.update(path.name for path in (previous_root, candidate_root) if path.parent == stage)
    checkpoint_names = set(names.values()) | {'capture.json', *SSD_CHECKPOINT_FILES[:2]}
    if published:
        checkpoint_names.add(SSD_ROLLBACK_PROOF)

    def inventory():
        require(ssd_rollback_layout(root, stage) == layout
                and {p.name for p in stage.iterdir()} == stage_names
                and {p.name for p in directory.iterdir()} == checkpoint_names,
                'SSD rollback artifact inventory mismatch')
        def identity(path):
            info = path.lstat()
            return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns,
                    info.st_ctime_ns, info.st_mode, info.st_uid, info.st_gid, info.st_nlink)
        paths = (stage, directory, checkpoint_intent(), previous_root, candidate_root,
                 Path(config['runtime_env']),
                 *(stage / n for n in sorted(stage_names - {'repo', 'previous'})),
                 *(directory / n for n in sorted(checkpoint_names)))
        if recovery:
            paths += (journal,)
        return {str(p): identity(p) for p in paths}

    before = inventory()
    previous, payload = verify_local_deployment(previous_config, deps, public_der)
    candidate, candidate_payload = verify_local_deployment(staged, deps, public_der)
    installed = read_installed_lock()
    allowed_locks = ((previous, payload),)
    terminal_raw = None
    if finalizing:
        terminal = ssd_terminal_receipt_path(entry)
        terminal_raw = read_upload_config_bytes(terminal, 0o600, 16384)
        saved = json.loads(terminal_raw, object_pairs_hook=unique_upload_json)
        require(type(saved) is dict and set(saved) == {
                    'format', 'entry', 'project', 'services', 'marker', 'upload_contract',
                    'candidate_payload_sha256', 'proof_sha256'}
                and saved['format'] == 'homecloud-ssd-terminal-v1' and saved['entry'] == entry
                and saved['candidate_payload_sha256'] == hashlib.sha256(candidate_payload).hexdigest(),
                'SSD terminal receipt does not bind candidate generation')
        allowed_locks = ((candidate, candidate_payload),) if retired else (
            (previous, payload), (candidate, candidate_payload))
    require(previous['manifest_sha256'] == entry['previous']
            and candidate['manifest_sha256'] == entry['candidate']
            and installed in allowed_locks, 'SSD rollback manifest pair mismatch')
    current = read_upload_config_bytes(Path(config['runtime_env']), 0o600, 65536)
    original = read_upload_config_bytes(original_path, 0o600, 65536)
    desired = read_upload_config_bytes(Path(staged['runtime_env']), 0o600, 65536)
    require(hashlib.sha256(original).hexdigest() == entry['runtime_sha256']
            and hashlib.sha256(desired).hexdigest() == entry['candidate_runtime_sha256'],
            'SSD rollback runtime binding mismatch')
    # DEPLOY cannot have installed the candidate runtime before the candidate
    # directory is active. During ROLLBACK_DEPLOY either bound runtime may
    # remain while the original directory is being restored.
    allowed = (original, desired) if recovery and (
        layout[0] == 'CANDIDATE_ACTIVE' or entry['step'] == 'ROLLBACK_DEPLOY') else (original,)
    if forward:
        allowed = (desired,)
    require(current in allowed, 'SSD rollback active runtime differs from layout')
    assert_runtime_identity(previous_config, previous)
    assert_runtime_identity(staged, candidate)
    authority = read_ssd_startup_binding(previous_authority, previous)
    require(json.loads(checkpoint_raw, object_pairs_hook=unique_upload_json)['upload_contract']
            == authority['upload_contract'], 'SSD rollback checkpoint intent mismatch')
    require(read_ssd_startup_binding(candidate_authority, candidate) == authority,
            'SSD rollback generation startup authority mismatch')
    helper = load_signed_module(previous_config, previous, 'update-backup.py')
    require(all(callable(helper.get(key)) for key in ('read_ssd_record', 'ssd_capture_intent'))
            and helper.get('SSD_INTENT_FILE') == SSD_CHECKPOINT_FILES[0]
            and helper.get('SSD_RECEIPT_FILE') == SSD_CHECKPOINT_FILES[1],
            'SSD rollback source lacks signed checkpoint contract')
    intent, intent_sha = helper['read_ssd_record'](directory, SSD_CHECKPOINT_FILES[0])
    receipt, receipt_sha = helper['read_ssd_record'](directory, SSD_CHECKPOINT_FILES[1])
    evidence = intent.get('evidence')
    external = external_compose_pair(previous_authority, previous, candidate_authority, candidate)
    external_sha256 = external_authority_sha256(external)
    capture_raw = read_upload_config_bytes(directory / 'capture.json', 0o600, 4096)
    captured = json.loads(capture_raw, object_pairs_hook=unique_upload_json)
    require(type(captured) is dict and (
                EXTERNAL_AUTHORITY_KEY not in captured if external_sha256 is None
                else captured.get(EXTERNAL_AUTHORITY_KEY) == external_sha256),
            'external library checkpoint authority differs from the original capture')
    if external is not None:
        require_external_checkpoint_helper(helper, nfs=external_binding_has_nfs(external))
    environment = {'HOMECLOUD_RECOVERY_MANIFEST_SHA256': entry['previous'],
                   'HOMECLOUD_RECOVERY_RUNTIME_SHA256': entry['runtime_sha256']}
    if external_sha256 is not None:
        environment[EXTERNAL_AUTHORITY_HANDOFF] = external_sha256
    require(hashlib.sha256(capture_raw).hexdigest() == intent['capture_sha256']
            and intent == helper['ssd_capture_intent'](directory, environment, evidence)
            and intent['operation_id'] == entry['ssd_operation_id']
            and evidence['upload_contract'] == authority['upload_contract']
            and {key: evidence['upload_physical'][key] for key in authority['upload_device']}
                == authority['upload_device'],
            'SSD rollback capture binding mismatch')
    require(set(receipt) == {'format', 'operation_id', 'intent_sha256', 'backup_id', 'metadata_sha256'}
            and receipt['format'] == helper['SSD_RECEIPT_FORMAT']
            and receipt['operation_id'] == entry['ssd_operation_id']
            and receipt['intent_sha256'] == intent_sha
            and receipt['backup_id'] == entry['backup_id']
            and receipt_sha == entry['ssd_checkpoint_sha256'], 'SSD rollback receipt binding mismatch')
    metadata_sha = verify_rollback_metadata(directory, entry['previous'], entry['backup_id'],
                                            verify_bytes=True, runtime=original)
    require(metadata_sha == receipt['metadata_sha256'], 'SSD rollback metadata binding mismatch')
    raw_metadata = read_upload_config_bytes(directory / names['meta'], 0o600, 16384)
    require(hashlib.sha256(raw_metadata).hexdigest() == metadata_sha,
            'SSD rollback metadata changed')
    metadata = json.loads(raw_metadata, object_pairs_hook=unique_upload_json)
    require(metadata['format_version'] == '2' and metadata['share_policy']['version'] == 1,
            'SSD rollback requires current backup share policy')
    proof = {'format': 'homecloud-ssd-rollback-v1', **{key: entry[key] for key in keys - {'format', 'step'}},
             'capture_sha256': intent['capture_sha256'], 'intent_sha256': intent_sha,
             'checkpoint_intent_sha256': hashlib.sha256(checkpoint_raw).hexdigest(),
             'metadata_sha256': metadata_sha, **authority, 'upload_physical': evidence['upload_physical'],
             'workspace_inventory_sha256': evidence['workspace_inventory_sha256'],
             'pending_guard_sha256': evidence['pending_guard_sha256']}
    if external_sha256 is not None:
        proof[EXTERNAL_AUTHORITY_KEY] = external_sha256
    if published:
        raw_proof = read_upload_config_bytes(directory / SSD_ROLLBACK_PROOF, 0o600, 16384)
        require(raw_proof == (canonical(proof) + '\n').encode()
                and hashlib.sha256(raw_proof).hexdigest() == entry['ssd_rollback_sha256'],
                'SSD rollback proof differs from proposed journal')
    if finalizing:
        require(saved['proof_sha256'] == hashlib.sha256(canonical(proof).encode()).hexdigest()
                and read_upload_config_bytes(terminal, 0o600, 16384) == terminal_raw,
                'SSD terminal receipt differs from signed historical proof')
    require(verify_local_deployment(previous_config, deps, public_der) == (previous, payload)
            and verify_local_deployment(staged, deps, public_der) == (candidate, candidate_payload)
            and read_installed_lock() == installed
            and read_upload_config_bytes(Path(config['runtime_env']), 0o600, 65536) == current
            and read_upload_config_bytes(original_path, 0o600, 65536) == original
            and read_upload_config_bytes(Path(staged['runtime_env']), 0o600, 65536) == desired
            and read_ssd_startup_binding(previous_authority, previous) == authority
            and read_ssd_startup_binding(candidate_authority, candidate) == authority
            and external_compose_pair(previous_authority, previous, candidate_authority, candidate) == external
            and read_upload_config_bytes(directory / 'capture.json', 0o600, 4096) == capture_raw
            and checkpoint_authority() == checkpoint_raw
            and (not recovery or journal_authority() == journal_raw)
            and inventory() == before, 'SSD rollback binding changed during qualification')
    verify_ssd_rollback_locks(descriptors)
    if retained_runtime:
        require(not journal_exists(), 'existing update journal prevents SSD rollback preparation')
    return proof, original, directory, stage


def publish_ssd_rollback_file(path, payload):
    """Durable exclusive publication; never replace retained evidence."""
    descriptor, temporary = tempfile.mkstemp(prefix='.ssd-rollback-', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            os.fchown(stream.fileno(), ROOT_UID, ROOT_GID)
            os.fchmod(stream.fileno(), 0o600)
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.link(temporary, path, follow_symlinks=False)
        os.unlink(temporary)
        fsync_dir(path.parent)
        require(read_upload_config_bytes(path, 0o600, 65536) == payload,
                'SSD rollback publication changed')
    finally:
        if os.path.lexists(temporary):
            os.unlink(temporary)


def record_ssd_rollback_binding(config, deps, public_der, entry, descriptors):
    """Prepare immutable kit and proposed journal; never start cutover.

    On interruption retain partial evidence and refuse legacy rollback. A future
    operational path must independently qualify the live writer/maintenance
    fence and isolated SQL restore before publishing this proposed journal.
    """
    entry = dict(entry)
    require(not journal_exists(), 'existing update journal prevents SSD rollback preparation')
    proof, original, directory, stage = inspect_ssd_rollback_binding(
        config, deps, public_der, entry, descriptors, published=False)
    payload = (canonical(proof) + '\n').encode()
    verify_ssd_rollback_locks(descriptors)
    publish_ssd_rollback_file(stage / ROLLBACK_RUNTIME, original)
    verify_ssd_rollback_locks(descriptors)
    publish_ssd_rollback_file(directory / SSD_ROLLBACK_PROOF, payload)
    proposed = {**entry, 'ssd_rollback_sha256': hashlib.sha256(payload).hexdigest()}
    verify_ssd_rollback_binding(config, deps, public_der, proposed, descriptors)
    require(not journal_exists(), 'update journal appeared during SSD rollback preparation')
    return proposed


def resume_ssd_rollback_binding(config, deps, public_der, entry, descriptors):
    """Resume only pre-journal kit publication after an interruption.

    Never recreate a missing original runtime, delete unknown files, overwrite
    retained evidence or advance a durable update journal. An existing complete
    kit must independently match the original transaction and all artifacts.
    No live writer fence, database restore or cutover authority is granted.
    """
    ssd_rollback_entry_keys(entry, published=False)
    entry = dict(entry)
    verify_ssd_rollback_locks(descriptors)
    require(not journal_exists(), 'existing update journal prevents SSD rollback preparation')
    root = Path(config['compose_project_dir'])
    stage = root.parent / '.homecloud-updater' / entry['candidate']
    directory = BASE_DIR / 'checkpoints' / entry['candidate']
    for path in (stage, directory):
        verify_deployment_parents(path)
        verify_deployment_directory(path, evidence=True)
        require(path.resolve(strict=True) == path, 'noncanonical SSD rollback directory')
    require(ssd_rollback_layout(root, stage)[0] == 'PREVIOUS_ACTIVE',
            'SSD rollback requires pre-cutover layout')
    original_path = stage / ROLLBACK_RUNTIME
    proof_path = directory / SSD_ROLLBACK_PROOF
    # lstat also detects dangling links; the protected read below refuses them.
    require(os.path.lexists(original_path), 'missing retained SSD rollback runtime')
    if os.path.lexists(proof_path):
        raw = read_upload_config_bytes(proof_path, 0o600, 16384)
        proposed = {**entry, 'ssd_rollback_sha256': hashlib.sha256(raw).hexdigest()}
    else:
        proof, _, _, _ = inspect_ssd_rollback_binding(
            config, deps, public_der, entry, descriptors,
            published=False, retained_runtime=True)
        raw = (canonical(proof) + '\n').encode()
        proposed = {**entry, 'ssd_rollback_sha256': hashlib.sha256(raw).hexdigest()}
        # The original runtime was exclusively published before the crash.
        # Make its directory durable before publishing the next record.
        fsync_dir(stage)
        verify_ssd_rollback_locks(descriptors)
        require(not journal_exists(), 'existing update journal prevents SSD rollback preparation')
        publish_ssd_rollback_file(proof_path, raw)
    verify_ssd_rollback_binding(config, deps, public_der, proposed, descriptors)
    # A previous process may have crashed after linking the final record but
    # before fsync of the directory. Do not overwrite that record on retry.
    fsync_dir(stage)
    fsync_dir(directory)
    verify_ssd_rollback_locks(descriptors)
    require(not journal_exists(), 'existing update journal prevents SSD rollback preparation')
    return proposed


def verify_ssd_rollback_binding(config, deps, public_der, entry, descriptors):
    """Verify the retained pre-cutover kit; no rollback or restart is admitted."""
    proof, _, _, _ = inspect_ssd_rollback_binding(
        config, deps, public_der, entry, descriptors, published=True)
    return proof


def verify_ssd_pre_database_recovery(config, deps, public_der, entry, descriptors):
    """Re-authenticate both generations and durable evidence after directory moves.

    This is inspection only. No filesystem mutation, Docker command, journal
    advancement, database restore or removal of the maintenance inhibitor.
    The original checkpoint intent must remain until SSD recovery is complete.
    """
    proof, _, _, _ = inspect_ssd_rollback_binding(
        config, deps, public_der, entry, descriptors, published=True, recovery=True)
    return proof


def load_ssd_restart_storage(config, lock):
    """Use only the two verified recovery sources; do not import ambient siblings."""
    import builtins
    import types

    def source(name):
        relative = 'scripts/' + name + '.py'
        path = Path(config['compose_project_dir']) / relative
        verify_deployment_parents(path)
        raw = read_upload_config_bytes(path, 0o644, 2 * 1024 * 1024)
        require(hashlib.sha256(raw).hexdigest() == lock['source_files'].get(relative),
                'SSD restart recovery source is not signed')
        return path, raw

    config_path, config_raw = source('recovery_config')
    storage_path, storage_raw = source('recovery_storage')
    recovery = types.ModuleType('recovery_config')
    recovery.__file__ = str(config_path)
    exec(compile(config_raw, str(config_path), 'exec'), recovery.__dict__)
    storage = {'__name__': 'homecloud_signed_restart_storage', '__file__': str(storage_path)}

    def signed_import(name, globals=None, locals=None, fromlist=(), level=0):
        if name == 'recovery_config' and level == 0:
            return recovery
        return builtins.__import__(name, globals, locals, fromlist, level)

    storage['__builtins__'] = dict(vars(builtins), __import__=signed_import)
    exec(compile(storage_raw, str(storage_path), 'exec'), storage)
    require(all(callable(storage.get(name)) for name in (
        'qualify_upload_physical', 'upload_host_probe', 'assert_no_restore_in_progress',
    )) and isinstance(storage.get('StorageError'), type),
            'SSD restart recovery capability unavailable')
    return storage


def verify_ssd_restart_inhibitor(path, expected, *, operation_id, running):
    """Check, never clear, the original inhibitor or its required absence."""
    require(type(operation_id) is str and HASH.fullmatch(operation_id),
            'invalid SSD checkpoint marker operation')
    directory = path.parent
    verify_deployment_parents(directory)
    before = directory.lstat()
    require(stat.S_ISDIR(before.st_mode)
            and (before.st_uid, before.st_gid, stat.S_IMODE(before.st_mode))
                == (ROOT_UID, ROOT_GID, 0o711), 'unsafe SSD restart maintenance directory')
    try:
        marker = path.lstat()
    except FileNotFoundError:
        require(running, 'SSD restart requires original maintenance inhibitor')
        result = None
    else:
        require(not running, 'SSD restart still inhibited')
        require([marker.st_dev, marker.st_ino] == expected
                and read_upload_config_bytes(path, 0o600, 128, checkpoint_operation=operation_id)
                    == b'homecloud-maintenance-v1\n'
                and os.path.samestat(marker, path.lstat()),
                'SSD restart maintenance inhibitor differs from capture')
        result = expected
    require(os.path.samestat(before, directory.lstat()), 'SSD restart maintenance directory changed')
    return result


@contextmanager
def ssd_backend_startup_lease(marker, expected, container_id, *, operation_id, reclaim_pristine=False):
    """Offer a non-replayable kernel lease while the host updater is alive.

    The caller must first qualify the exact stopped candidate container, hold
    both operation locks, and enforce the durable DATABASE/APPLICATION phase.
    This primitive does not authorize cutover, start Docker, or remove the
    inhibitor. A crash may leave an inode but cannot leave its OFD locked.
    """
    require(type(reclaim_pristine) is bool
            and type(container_id) is str and HASH.fullmatch(container_id)
            and marker.name == 'maintenance.inhibit'
            and type(operation_id) is str and HASH.fullmatch(operation_id)
            and type(expected) is list and len(expected) == 2
            and all(type(value) is int and value >= 0 for value in expected),
            'invalid SSD startup lease identity')
    directory = marker.parent
    verify_deployment_parents(directory)
    from contextlib import ExitStack

    with ExitStack() as stack:
        dir_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        stack.callback(os.close, dir_fd)
        opened_dir = os.fstat(dir_fd)

        def confirm_marker():
            require(directory.is_absolute() and directory.resolve(strict=True) == directory
                    and os.path.samestat(opened_dir, directory.lstat())
                    and (opened_dir.st_uid, opened_dir.st_gid, stat.S_IMODE(opened_dir.st_mode))
                        == (ROOT_UID, ROOT_GID, 0o711), 'SSD startup lease directory changed')
            observed = os.stat(marker.name, dir_fd=dir_fd, follow_symlinks=False)
            require([observed.st_dev, observed.st_ino] == expected
                    and stat.S_ISREG(observed.st_mode)
                    and (observed.st_uid, observed.st_gid, stat.S_IMODE(observed.st_mode), observed.st_nlink)
                        == (ROOT_UID, ROOT_GID, 0o600, 1)
                    and read_upload_config_bytes(marker, 0o600, 128, checkpoint_operation=operation_id)
                        == b'homecloud-maintenance-v1\n'
                    and os.path.samestat(observed, os.stat(marker.name, dir_fd=dir_fd,
                                                          follow_symlinks=False)),
                    'SSD startup lease inhibitor changed')

        confirm_marker()
        name = f'ssd-update-start.{container_id[:12]}.{expected[0]}.{expected[1]}'
        def create():
            return os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                           0o600, dir_fd=dir_fd)

        try:
            fd = create()
        except FileExistsError as error:
            require(reclaim_pristine, 'SSD startup lease already exists')
            try:
                stale = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                                dir_fd=dir_fd)
                try:
                    # An exclusive lock would make the in-container probe
                    # briefly see a live permit. A shared lock excludes an already
                    # live exclusive holder without creating that condition.
                    fcntl.flock(stale, fcntl.LOCK_SH | fcntl.LOCK_NB)
                    info = os.fstat(stale)
                    confirm_marker()
                    require(stat.S_ISREG(info.st_mode) and info.st_uid == ROOT_UID
                            and info.st_gid == ROOT_GID and info.st_nlink == 1
                            and info.st_size == 0 and stat.S_IMODE(info.st_mode) in (0o600, 0o644)
                            and os.path.samestat(info, os.stat(name, dir_fd=dir_fd,
                                                              follow_symlinks=False)),
                            'SSD stale startup lease identity changed')
                    os.unlink(name, dir_fd=dir_fd)
                    os.fsync(dir_fd)
                    fd = create()
                finally:
                    os.close(stale)
            except OSError as refusal:
                raise Refusal('SSD startup lease is live or cannot be safely reclaimed') from refusal
        stack.callback(os.close, fd)
        opened = os.fstat(fd)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            confirm_marker()
            require(os.path.samestat(opened, os.stat(name, dir_fd=dir_fd, follow_symlinks=False)),
                    'SSD startup lease replaced before publication')
            os.fchown(fd, ROOT_UID, ROOT_GID)
            # Readable only after locking; no token or private bytes are stored.
            os.fchmod(fd, 0o644)
            os.fsync(fd)
            os.fsync(dir_fd)
            confirm_marker()
            visible = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
            require(os.path.samestat(opened, visible)
                    and (visible.st_uid, visible.st_gid, stat.S_IMODE(visible.st_mode),
                         visible.st_nlink, visible.st_size) == (ROOT_UID, ROOT_GID, 0o644, 1, 0),
                    'SSD startup lease changed after publication')
            yield directory / name
        finally:
            # Remove only this inode, and do so before dropping the lock.
            # Missing is harmless (early revocation); replacement is refused.
            try:
                current = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                require(os.path.samestat(opened, current), 'SSD startup lease replaced during cleanup')
                os.unlink(name, dir_fd=dir_fd)
                os.fsync(dir_fd)


@contextmanager
def ssd_deployment_fence(config, deps, public_der, entry, descriptors, proof):
    """Keep both storage-root flocks and the original inhibitor during moves."""
    from contextlib import ExitStack

    verify_ssd_rollback_locks(descriptors)
    root = Path(config['compose_project_dir'])
    stage = root.parent / '.homecloud-updater' / entry['candidate']
    _, previous_root, _ = ssd_rollback_layout(root, stage)
    previous_config = dict(config, compose_project_dir=str(previous_root))
    previous, payload = verify_local_deployment(previous_config, deps, public_der)
    require(previous['manifest_sha256'] == entry['previous']
            and read_installed_lock() == (previous, payload),
            'SSD cutover original generation changed')
    storage = load_ssd_restart_storage(previous_config, previous)
    preflight = load_signed_module(
        previous_config, previous, 'preflight.py', directory='deploy/linux')
    helper = load_signed_module(previous_config, previous, 'update-backup.py')
    require(all(callable(storage.get(name)) for name in (
        'verify_backup_capture', 'upload_empty_inventory', 'qualify_upload_physical',
    )) and callable(helper.get('parse_capture'))
            and callable(preflight.get('check_prepared_upload')),
            'SSD cutover signed fence capability unavailable')

    # In PREVIOUS_MOVED the active Compose root does not exist. Use the
    # signed previous generation which the cutover proof just requalified.
    prefix = docker_prefix(previous_config)
    storage['docker_command'] = lambda: list(prefix)

    def query(args, json_result=False):
        require(list(args[:len(prefix)]) == prefix
                and args[len(prefix):len(prefix) + 1] in (['inspect'], ['ps']),
                'unexpected SSD cutover Docker inspection')
        output = check_output(config, deps, args)
        return json.loads(output) if json_result else output

    storage['query'] = query
    preflight['command'] = storage['upload_host_probe']
    _, inventory, inventory_raw = read_upload_lifecycle_inventory()
    require(hashlib.sha256(inventory_raw).hexdigest()
            == proof['upload_contract']['inventory_sha256'],
            'SSD cutover inventory changed')

    directory = BASE_DIR / 'checkpoints' / entry['candidate']
    capture_path = directory / 'capture.json'
    capture_raw = read_upload_config_bytes(capture_path, 0o600, 4096)
    require(hashlib.sha256(capture_raw).hexdigest() == proof['capture_sha256'],
            'SSD cutover capture changed')
    external_sha256 = proof.get(EXTERNAL_AUTHORITY_KEY)
    capture = helper['parse_capture'](capture_raw, {
        'HOMECLOUD_RECOVERY_MANIFEST_SHA256': entry['previous'],
        'HOMECLOUD_RECOVERY_RUNTIME_SHA256': entry['runtime_sha256'],
        **({EXTERNAL_AUTHORITY_HANDOFF: external_sha256} if external_sha256 is not None else {}),
    })
    require(capture['operation_id'] == entry['ssd_operation_id'],
            'SSD cutover operation changed')
    original = read_upload_config_bytes(stage / ROLLBACK_RUNTIME, 0o600, 65536)
    require(hashlib.sha256(original).hexdigest() == entry['runtime_sha256'],
            'SSD cutover original runtime changed')
    values = parse_runtime_values(original)
    hdd = Path(inventory['hdd']['data'])
    upload = Path(inventory['upload']['data'])
    require(values.get('HDD_STORAGE_DIR') == str(hdd)
            and values.get('SSD_DB_DIR') == inventory['ssd']['data']
            and values.get('COMPOSE_PROJECT_NAME'),
            'SSD cutover permanent storage mapping changed')
    backend, image = capture['service_identities']['backend']
    snapshot = {
        'project': values['COMPOSE_PROJECT_NAME'],
        'container_id': backend, 'image_id': image,
        'type': 'bind', 'target': '/storage', 'source': str(hdd),
        'bind_identity': capture['storage_identity'],
    }
    marker = CONFIG_PATH.parent / 'maintenance' / 'maintenance.inhibit'
    physical = proof['upload_physical']

    with ExitStack() as stack:
        pins = []
        for path, expected in ((hdd, capture['storage_identity']),
                               (upload, physical['workspace_identity'])):
            require(path.is_absolute() and path.resolve(strict=True) == path,
                    'noncanonical SSD cutover storage root')
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY
                         | os.O_NOFOLLOW | os.O_CLOEXEC)
            stack.callback(os.close, fd)
            opened = os.fstat(fd)
            require(stat.S_ISDIR(opened.st_mode)
                    and (opened.st_uid, opened.st_gid, stat.S_IMODE(opened.st_mode))
                        == (1001, 65533, 0o700)
                    and [opened.st_dev, opened.st_ino] == expected
                    and os.path.samestat(opened, path.lstat()),
                    'SSD cutover storage descriptor mismatch')
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            pins.append((path, fd, expected))

        require(os.fstat(pins[0][1]).st_dev != os.fstat(pins[1][1]).st_dev,
                'SSD cutover storage devices overlap')

        def confirm():
            verify_ssd_rollback_locks(descriptors)
            require(read_upload_lifecycle_inventory()[2] == inventory_raw
                    and read_upload_config_bytes(capture_path, 0o600, 4096) == capture_raw,
                    'SSD cutover authority changed')
            previous_placement = ssd_rollback_layout(root, stage)[1]
            current = qualified_external_compose(
                dict(config, compose_project_dir=str(previous_placement)), previous)
            require(external_authority_sha256(current) == external_sha256,
                    'external library checkpoint authority changed during deployment move')
            for path, fd, expected in pins:
                opened = os.fstat(fd)
                require([opened.st_dev, opened.st_ino] == expected
                        and (opened.st_uid, opened.st_gid, stat.S_IMODE(opened.st_mode))
                            == (1001, 65533, 0o700)
                        and path.resolve(strict=True) == path
                        and os.path.samestat(opened, path.lstat()),
                        'SSD cutover storage root changed')
                contender = os.open(path, os.O_RDONLY | os.O_DIRECTORY
                                    | os.O_NOFOLLOW | os.O_CLOEXEC)
                try:
                    require(os.path.samestat(os.fstat(contender), opened),
                            'SSD cutover storage contender changed')
                    try:
                        fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except OSError as error:
                        if error.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                            raise
                    else:
                        raise Refusal('SSD cutover writer fence lost')
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                finally:
                    os.close(contender)
            require(storage['qualify_upload_physical'](inventory, preflight) == physical,
                    'SSD cutover physical identity changed')
            verify_ssd_restart_inhibitor(marker, capture['marker_identity'],
                                 operation_id=entry['ssd_operation_id'], running=False)
            storage['verify_backup_capture'](
                snapshot, descriptors[0], capture['marker_identity'], upload_root=upload)
            require(storage['upload_empty_inventory'](pins[1][1], upload, physical)
                    == proof['workspace_inventory_sha256'],
                    'SSD cutover workspace inventory changed')
            verify_ssd_rollback_locks(descriptors)

        confirm()
        yield confirm
        confirm()


def transition_ssd_pre_database_deployment(
    config, deps, public_der, entry, descriptors, *, rollback=False,
):
    """Perform only reversible, inhibited deployment/runtime moves.

    The DATABASE boundary is deliberately not advanced here. No Docker start,
    stop, migration, restore, inhibitor removal or SSD cleanup is permitted.
    """
    require(type(rollback) is bool and type(entry) is dict
            and entry.get('step') in (
                ('DEPLOY', 'ROLLBACK_DEPLOY') if rollback else ('DEPLOY',)),
            'unsafe SSD automatic rollback boundary')
    entry = dict(entry)
    proof = verify_ssd_pre_database_recovery(config, deps, public_der, entry, descriptors)
    root = Path(config['compose_project_dir'])
    stage = root.parent / '.homecloud-updater' / entry['candidate']
    pending, prior = stage / 'repo', stage / 'previous'
    runtime = Path(config['runtime_env'])
    original = read_upload_config_bytes(stage / ROLLBACK_RUNTIME, 0o600, 65536)
    candidate = read_upload_config_bytes(stage / 'runtime.env', 0o600, 65536)
    require(hashlib.sha256(original).hexdigest() == entry['runtime_sha256']
            and hashlib.sha256(candidate).hexdigest() == entry['candidate_runtime_sha256'],
            'SSD cutover retained runtime changed')

    with ssd_deployment_fence(config, deps, public_der, entry, descriptors, proof) as confirm:
        require(verify_ssd_pre_database_recovery(
            config, deps, public_der, entry, descriptors) == proof,
            'SSD cutover binding changed after acquiring fences')

        def check():
            confirm()
            require(read_bundle_journal(ssd_recovery=True) == entry,
                    'SSD cutover journal changed')
            require(read_upload_config_bytes(stage / ROLLBACK_RUNTIME, 0o600, 65536) == original
                    and read_upload_config_bytes(stage / 'runtime.env', 0o600, 65536) == candidate,
                    'SSD cutover retained runtime changed')
            active = read_upload_config_bytes(runtime, 0o600, 65536)
            require(active in (original, candidate), 'SSD cutover active runtime changed')
            return ssd_rollback_layout(root, stage)[0]

        def move(source, target, expected, result):
            require(check() == expected, 'SSD cutover layout changed before rename')
            require(not os.path.lexists(target), 'SSD cutover rename destination occupied')
            os.rename(source, target)
            fsync_dir(root.parent)
            fsync_dir(stage)
            require(check() == result, 'SSD cutover layout changed after rename')

        layout = check()
        if rollback:
            if entry['step'] == 'DEPLOY':
                advance_bundle(entry, 'ROLLBACK_DEPLOY')
                require(check() == layout, 'SSD rollback layout changed after journal')
            if layout == 'CANDIDATE_ACTIVE':
                move(root, pending, 'CANDIDATE_ACTIVE', 'PREVIOUS_MOVED')
                layout = 'PREVIOUS_MOVED'
            if layout == 'PREVIOUS_MOVED':
                move(prior, root, 'PREVIOUS_MOVED', 'PREVIOUS_ACTIVE')
            expected, desired = 'PREVIOUS_ACTIVE', original
        else:
            if layout == 'PREVIOUS_ACTIVE':
                move(root, prior, 'PREVIOUS_ACTIVE', 'PREVIOUS_MOVED')
                layout = 'PREVIOUS_MOVED'
            if layout == 'PREVIOUS_MOVED':
                move(pending, root, 'PREVIOUS_MOVED', 'CANDIDATE_ACTIVE')
            expected, desired = 'CANDIDATE_ACTIVE', candidate

        require(check() == expected, 'SSD cutover final layout mismatch')
        if read_upload_config_bytes(runtime, 0o600, 65536) != desired:
            write_private_file(runtime, desired, 0o600, ROOT_GID)
        require(check() == expected
                and read_upload_config_bytes(runtime, 0o600, 65536) == desired,
                'SSD cutover final runtime mismatch')
        require(verify_ssd_pre_database_recovery(
            config, deps, public_der, entry, descriptors) == proof,
            'SSD cutover final binding mismatch')
        confirm()
    return entry


def advance_ssd_forward_journal(entry, next_step, descriptors):
    """A compare-and-advance under both operation locks; never edit the caller."""
    require(type(entry) is dict and entry.get('step') in ('DEPLOY', *SSD_FORWARD_PHASES[:-1]),
            'invalid SSD forward journal phase')
    chain = ('DEPLOY', *SSD_FORWARD_PHASES)
    require(next_step == chain[chain.index(entry['step']) + 1],
            'SSD forward journal cannot jump or rewind')
    verify_ssd_rollback_locks(descriptors)
    require(read_bundle_journal(ssd_recovery=True, dispatch_only=True) == entry,
            'SSD forward journal changed before write')
    updated = dict(entry)
    advance_bundle(updated, next_step)
    require(read_bundle_journal(ssd_recovery=True, dispatch_only=True) == updated,
            'SSD forward journal changed after write')
    verify_ssd_rollback_locks(descriptors)
    return updated


def publish_ssd_database_boundary(config, deps, public_der, entry, descriptors):
    """Write the irreversible DATABASE boundary before any new DB operation.

    The caller must be ready to reconcile the candidate forward. Keep both
    writer flocks and the original inhibitor through durable publication;
    no service may start inside this fence or inside this function.
    """
    require(type(entry) is dict and entry.get('step') == 'DEPLOY',
            'SSD database boundary requires DEPLOY journal')
    proof = verify_ssd_pre_database_recovery(config, deps, public_der, entry, descriptors)
    root = Path(config['compose_project_dir'])
    stage = root.parent / '.homecloud-updater' / entry['candidate']
    with ssd_deployment_fence(config, deps, public_der, entry, descriptors, proof) as confirm:
        require(ssd_rollback_layout(root, stage)[0] == 'CANDIDATE_ACTIVE',
                'SSD database boundary requires active candidate deployment')
        verify_bound_runtime_receipt(config, entry)
        require(verify_ssd_pre_database_recovery(
            config, deps, public_der, entry, descriptors) == proof,
            'SSD database boundary proof changed')
        confirm()
        verify_bound_runtime_receipt(config, entry)
        updated = advance_ssd_forward_journal(entry, 'DATABASE', descriptors)
        confirm()
        return updated


def verify_ssd_forward_startup(config, deps, public_der, entry, descriptors, *,
                               finalizing=False, retired=False):
    """Match the current durable journal to exact signed forward authority."""
    proof, _, _, _ = inspect_ssd_rollback_binding(
        config, deps, public_der, entry, descriptors,
        published=True, recovery=True, forward=True, finalizing=finalizing, retired=retired,
    )
    return proof


def log_ssd_database_marker(marker):
    try:
        print(marker, file=sys.stderr)
    except OSError:
        pass


@contextmanager
def ssd_database_stage(stage):
    """Report only stable phase labels; never print exception details."""
    require(stage in ('DISARM_DB', 'STOP_REPLY', 'POST_STOP_VERIFY',
                      'PREPARE_DB', 'BIND_START_DB'), 'invalid SSD database stage')
    try:
        yield
    except Exception:
        log_ssd_database_marker('SSD_DATABASE_STAGE_FAILED ' + stage)
        raise


def stop_original_ssd_database(config, deps, public_der, entry, descriptors):
    """Quiesce only the captured DB, after the irreversible boundary is durable."""
    require(type(entry) is dict and entry.get('step') == 'DATABASE',
            'SSD original database stop requires the DATABASE boundary')
    proof = verify_ssd_forward_startup(config, deps, public_der, entry, descriptors)
    capture_raw = read_upload_config_bytes(checkpoint_directory(entry['candidate']) / 'capture.json',
                                           0o600, 4096)
    require(hashlib.sha256(capture_raw).hexdigest() == proof['capture_sha256'],
            'SSD original database capture changed')
    identity, image = json.loads(capture_raw, object_pairs_hook=unique_upload_json)['service_identities']['db']
    require(type(identity) is str and HASH.fullmatch(identity)
            and type(image) is str and DIGEST.fullmatch(image), 'invalid captured original database')
    docker = docker_prefix(config)
    def present():
        observed = check_output(config, deps, docker + [
            'container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', 'id=' + identity,
        ], timeout=15)
        require(observed in ('', identity), 'SSD original database selection changed')
        return bool(observed)

    if not present():
        return

    with ssd_deployment_fence(config, deps, public_der, entry, descriptors, proof) as confirm:
        runtime = read_runtime_values(config)
        project = runtime.get('COMPOSE_PROJECT_NAME')
        database = runtime.get('SSD_DB_DIR')
        require(type(project) is str and project and type(database) is str and Path(database).is_absolute(),
                'SSD original database runtime mapping invalid')

        def observe():
            selected = compose_command(config, 'ps', '--all', '-q', 'db',
                                       upload_receipt=proof['upload_contract'])
            require(check_output(config, deps, selected, timeout=15) == identity,
                    'SSD original database is not the selected Compose DB')
            items = json.loads(check_output(config, deps, docker + [
                'container', 'inspect', identity,
            ], timeout=15))
            require(type(items) is list and len(items) == 1 and type(items[0]) is dict,
                    'invalid SSD original database inspection')
            item = items[0]
            labels = item.get('Config', {}).get('Labels', {})
            mounts = item.get('Mounts', [])
            selected_mount = [m for m in mounts if m.get('Destination') == '/var/lib/postgresql/data']
            state = item.get('State', {})
            policy = item.get('HostConfig', {}).get('RestartPolicy', {})
            require(item.get('Id') == identity and item.get('Image') == image
                    and labels.get('com.docker.compose.project') == project
                    and labels.get('com.docker.compose.service') == 'db'
                    and labels.get('com.docker.compose.oneoff') == 'False'
                    and len(selected_mount) == 1
                    and selected_mount[0].get('Type') == 'bind'
                    and selected_mount[0].get('Source') == database
                    and selected_mount[0].get('RW') is True
                    and all(state.get(key) is False for key in ('Paused', 'Restarting', 'Dead'))
                    and policy in ({'Name': 'no', 'MaximumRetryCount': 0},
                                   {'Name': 'unless-stopped', 'MaximumRetryCount': 0}),
                    'SSD original database identity or mount changed')
            require((state.get('Running') is True and state.get('Status') == 'running'
                     and state.get('Health', {}).get('Status') == 'healthy') or
                    (state.get('Running') is False and state.get('Status') == 'exited'
                     and type(state.get('ExitCode')) is int and state['ExitCode'] == 0),
                    'SSD original database is not healthy or cleanly stopped')
            return state['Running'], policy['Name']

        def verify():
            confirm()
            require(read_bundle_journal(ssd_recovery=True, dispatch_only=True) == entry,
                    'SSD DATABASE journal changed before quiescing originals')

        with ssd_database_stage('DISARM_DB'):
            verify()
            running, policy = observe()
            if policy != 'no':
                verify()
                require(check_output(config, deps, docker + [
                    'update', '--restart=no', identity,
                ], timeout=30) == identity, 'SSD original database disarm failed')
            verify()
            require(observe() == (running, 'no'), 'SSD original database changed before stop')
        uncertain = None
        if running:
            with ssd_database_stage('STOP_REPLY'):
                try:
                    # -t is stable across Docker CLI releases. Newer clients
                    # print the deprecated --time warning on stdout.
                    reply = check_output(config, deps, docker + [
                        'stop', '-t', '60', identity,
                    ], timeout=75)
                except subprocess.TimeoutExpired:
                    uncertain = 'timeout'
                except Refusal as error:
                    if error.args != ('runtime verification command failed',):
                        raise
                    uncertain = 'command_failed'
                else:
                    require(reply == identity, 'SSD original database stop identity changed')
                if uncertain:
                    log_ssd_database_marker('SSD_DATABASE_STOP_REPLY_UNCERTAIN ' + uncertain)

        # The daemon can commit a stop even if the CLI loses its response.
        # Never resend the mutation; advance only after exact read-only proof
        # of a clean exit with restart disabled, under the same signed fence.
        with ssd_database_stage('POST_STOP_VERIFY'):
            for attempt in range(5):
                verify()
                observed = observe()
                require(observed[1] == 'no', 'SSD original database restart policy changed after stop')
                if observed == (False, 'no'):
                    if uncertain:
                        log_ssd_database_marker('SSD_ORIGINAL_DATABASE_STOP_RECONCILED ' + uncertain)
                    return
                if attempt < 4:
                    time.sleep(0.5)
            raise Refusal('SSD original database did not stop cleanly')


def qualify_ssd_database_authority(config, deps, public_der, entry, descriptors):
    """Revalidate the captured inhibition and existing PostgreSQL data directory."""
    proof = verify_ssd_forward_startup(config, deps, public_der, entry, descriptors)
    candidate, _ = verify_local_deployment(config, deps, public_der)
    previous, _ = read_installed_lock()
    project, runtime_hash = verify_recovery_runtime(config, public_der, signed_updates=True)
    require(candidate['manifest_sha256'] == entry['candidate']
            and previous['manifest_sha256'] == entry['previous']
            and runtime_hash == entry['candidate_runtime_sha256'],
            'SSD database generation changed')
    raw = read_upload_config_bytes(checkpoint_directory(entry['candidate']) / 'capture.json',
                                   0o600, 4096)
    require(hashlib.sha256(raw).hexdigest() == proof['capture_sha256'],
            'SSD database capture changed')
    capture = json.loads(raw, object_pairs_hook=unique_upload_json)
    verify_ssd_restart_inhibitor(CONFIG_PATH.parent / 'maintenance' / 'maintenance.inhibit',
                                 capture['marker_identity'],
                                 operation_id=entry['ssd_operation_id'], running=False)
    _, inventory, inventory_raw = read_upload_lifecycle_inventory()
    receipt = proof['upload_contract']
    require(hashlib.sha256(inventory_raw).hexdigest() == receipt['inventory_sha256'],
            'SSD database storage inventory changed')
    disk = inventory['ssd']
    pgdata = Path(disk['data'])
    require(read_runtime_values(config).get('SSD_DB_DIR') == str(pgdata)
            and pgdata.is_absolute() and pgdata.resolve(strict=True) == pgdata,
            'SSD database data path changed')
    preflight = load_signed_module(config, candidate, 'preflight.py', directory='deploy/linux')
    storage = load_ssd_restart_storage(config, candidate)
    preflight['command'] = storage['upload_host_probe']
    uid, gid = inventory['postgres_uid'], inventory['postgres_gid']
    try:
        storage['assert_no_restore_in_progress'](CONFIG_PATH.parent / 'maintenance')
        preflight['check_disk'](disk, 'db')
        preflight['check_data_directory'](str(pgdata), disk, uid, gid)
        preflight['check_gate_files']('db', disk, uid, gid, str(CONFIG_PATH.parent))
        preflight['check_postgres_layout'](str(pgdata))
    except (storage['StorageError'], preflight['Refusal']) as error:
        raise Refusal('SSD database physical qualification refused') from error
    with ExitStack() as stack:
        fd = os.open(pgdata, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        require((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (uid, gid, 0o700)
                and os.path.samestat(info, pgdata.lstat()), 'SSD database directory identity changed')
        version_fd = os.open('PG_VERSION', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                             | os.O_CLOEXEC, dir_fd=fd)
        stack.callback(os.close, version_fd)
        version = os.fstat(version_fd)
        require(stat.S_ISREG(version.st_mode) and version.st_nlink == 1
                and version.st_dev == info.st_dev and version.st_uid == uid
                and re.fullmatch(rb'[1-9][0-9]*(?:\.[0-9]+)?\n', os.read(version_fd, 32))
                and os.path.samestat(info, pgdata.lstat()),
                'SSD database is not an existing PostgreSQL cluster')
    docker = docker_prefix(config)
    original, original_image = capture['service_identities']['db']
    for old_id, _ in capture['service_identities'].values():
        require(type(old_id) is str and HASH.fullmatch(old_id),
                'invalid SSD database captured container identity')
        require(check_output(config, deps, docker + [
            'ps', '--quiet', '--no-trunc', '--filter', 'id=' + old_id,
        ], timeout=10) == '', 'captured service is still running at SSD database boundary')
    return candidate, previous, project, receipt, (info.st_dev, info.st_ino, original, original_image)


def inspect_bound_ssd_database(config, deps, entry, candidate, project, receipt, disk, *,
                               allow_prepared_restart=False):
    report = qualify_upload_runtime(
        config, deps, candidate, project, roles=('db',), expected_receipt=receipt,
        forward_database="prepare" if allow_prepared_restart else "reconcile",
    )
    require(report['manifest_sha256'] == entry['candidate']
            and report['runtime_sha256'] == entry['candidate_runtime_sha256']
            and report['project'] == project and report['upload'] == receipt
            and set(report['containers']) == {'db'}, 'SSD database runtime report changed')
    database = dict(report['containers']['db'])
    state = database.pop('forward_state')
    require(database['container_id'] != disk[2], 'captured original DB is not the candidate')
    return state, database


def ssd_forward_db_binding_path(entry):
    return BASE_DIR / 'status' / ('ssd-forward-db-' + entry['candidate'] + '.json')


def ssd_forward_db_binding_bytes(entry, project, disk, database):
    return (canonical({'format': 'homecloud-ssd-forward-db-v1',
                       'entry': dict(entry, step='DATABASE'),
                       'project': project, 'disk': list(disk),
                       'database': database}) + '\n').encode()


def prepare_bound_ssd_database(config, deps, public_der, entry, descriptors):
    """Create but do not start the candidate DB; never recreate a bound DB."""
    require(type(entry) is dict and entry.get('step') == 'DATABASE',
            'SSD database preparation requires durable DATABASE journal')
    authority = qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
    candidate, _, project, receipt, disk = authority
    path = ssd_forward_db_binding_path(entry)
    verify_deployment_parents(path)
    argv = compose_command(config, upload_receipt=receipt)
    docker = docker_prefix(config)
    old_id, old_image = disk[2:]

    def selected():
        result = check_output(config, deps, argv + ['ps', '--all', '-q', 'db'], timeout=15)
        require(not result or HASH.fullmatch(result), 'SSD database Compose selection ambiguous')
        return result

    def verify_unbound(expected):
        require(not os.path.lexists(path), 'SSD database binding already exists')
        require(qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
                == authority and selected() == expected, 'SSD database preparation authority changed')

    present = selected()
    verify_unbound(present)
    if present in ('', old_id):
        if present:
            original = check_output(config, deps, docker + [
                'container', 'inspect', '--format',
                '{{.Id}}\n{{.Image}}\n{{.State.Status}} {{.State.Running}} '
                '{{.State.Paused}} {{.State.Restarting}}', old_id,
            ], timeout=15).splitlines()
            require(original == [old_id, old_image, 'exited false false false'],
                    'SSD database captured original is not the exact stopped container')
        verify_unbound(present)
        check_output(config, deps, argv + [
            'up', '--no-start', '--no-build', '--pull', 'never', '--no-deps',
            '--force-recreate' if present else '--no-recreate', 'db',
        ], timeout=120)

    state, database = inspect_bound_ssd_database(
        config, deps, entry, candidate, project, receipt, disk, allow_prepared_restart=True)
    require(state in ('created', 'created-armed'),
            'SSD database preparation refuses a previously started container')
    verify_unbound(database['container_id'])
    if state == 'created-armed':
        result = check_output(config, deps, docker + [
            'update', '--restart=no', database['container_id'],
        ], timeout=30)
        require(result == database['container_id'], 'SSD database disarm identity mismatch')
    require(inspect_bound_ssd_database(
        config, deps, entry, candidate, project, receipt, disk) == ('created', database),
        'SSD database preparation differs after disabling restarts')
    verify_unbound(database['container_id'])
    return database


def reconcile_bound_ssd_database(config, deps, public_der, entry, descriptors):
    """Start a qualified prepared DB or re-observe the same DB after restart.

    Persist the exact Docker configuration and physical directory identity before
    the first start. A lost response or unexpected container replacement must
    not cause another start, a recreation, or a rollback.
    """
    require(type(entry) is dict and entry.get('step') == 'DATABASE',
            'SSD database start requires durable DATABASE journal')
    authority = qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
    candidate, previous, project, receipt, disk = authority
    state, database = inspect_bound_ssd_database(
        config, deps, entry, candidate, project, receipt, disk)
    path = ssd_forward_db_binding_path(entry)
    verify_deployment_parents(path)
    body = ssd_forward_db_binding_bytes(entry, project, disk, database)
    if not os.path.lexists(path):
        require(state == 'created', 'SSD database running without a durable binding')
        publish_ssd_rollback_file(path, body)

    def verify_binding():
        verify_ssd_rollback_locks(descriptors)
        require(read_bundle_journal(ssd_recovery=True, dispatch_only=True) == entry,
                'SSD database journal changed')
        require(read_upload_config_bytes(path, 0o600, 4096) == body,
                'SSD database binding differs from the observed candidate')

    verify_binding()
    if state == 'created':
        require(qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
                == authority and inspect_bound_ssd_database(
                    config, deps, entry, candidate, project, receipt, disk) == ('created', database),
                'SSD database startup identity changed before start')
        verify_binding()
        result = check_output(config, deps, docker_prefix(config) + [
            'start', database['container_id'],
        ], timeout=60)
        require(result == database['container_id'], 'SSD database Docker start identity mismatch')
        state = 'starting'
    deadline = time.monotonic() + 300
    while state != 'healthy':
        verify_binding()
        require(state == 'starting' and time.monotonic() < deadline,
                'SSD database readiness deadline exceeded or unexpected state')
        state, observed = inspect_bound_ssd_database(
            config, deps, entry, candidate, project, receipt, disk)
        require(observed == database, 'SSD database binding differs during readiness')
        if state != 'healthy':
            time.sleep(min(0.5, max(0.0, deadline - time.monotonic())))

    compatibility = load_signed_module(config, candidate, 'update-compatibility.py')
    require(callable(compatibility.get('check_applied_migrations')),
            'SSD database candidate lacks migration inventory check')
    check_applied_history(config, deps, compatibility, previous, upload_receipt=receipt,
                          candidate_authority=candidate, database_container=database['container_id'])
    require(qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
            == authority and inspect_bound_ssd_database(
                config, deps, entry, candidate, project, receipt, disk) == ('healthy', database),
            'SSD database qualification changed after reading migration history')
    verify_binding()
    return database


def qualify_bound_ssd_backend_start(config, deps, public_der, entry, descriptors):
    """Select the isolated candidate backend; return authority, never start it."""
    require(type(entry) is dict and entry.get('step') == 'APPLICATION',
            'SSD backend startup requires durable APPLICATION journal')
    proof = verify_ssd_forward_startup(config, deps, public_der, entry, descriptors)
    candidate, _ = verify_local_deployment(config, deps, public_der)
    require(candidate['manifest_sha256'] == entry['candidate'],
            'SSD backend startup candidate deployment changed')
    project, runtime_hash = verify_recovery_runtime(config, public_der, signed_updates=True)
    require(runtime_hash == entry['candidate_runtime_sha256'],
            'SSD backend startup runtime changed')
    report = qualify_upload_runtime(
        config, deps, candidate, project, roles=('backend',),
        expected_receipt=proof['upload_contract'], prepared_backend=True,
    )
    require(report['manifest_sha256'] == entry['candidate']
            and report['runtime_sha256'] == runtime_hash and report['project'] == project
            and report['upload'] == proof['upload_contract']
            and set(report['containers']) == {'backend'},
            'SSD backend startup report differs from candidate')
    capture_path = checkpoint_directory(entry['candidate']) / 'capture.json'
    raw = read_upload_config_bytes(capture_path, 0o600, 4096)
    require(hashlib.sha256(raw).hexdigest() == proof['capture_sha256'],
            'SSD backend startup capture changed')
    capture = json.loads(raw, object_pairs_hook=unique_upload_json)
    require(verify_ssd_forward_startup(config, deps, public_der, entry, descriptors) == proof,
            'SSD backend startup authority changed')
    return {'container': dict(report['containers']['backend']),
            'marker_identity': list(capture['marker_identity'])}


@contextmanager
def ssd_candidate_backend_start_window(config, deps, public_der, entry, descriptors):
    """Expose the exact backend ID with a live lease for the checked caller.

    This is not a general maintenance bypass. Do not mix with the stopped
    writer-storage fence: the backend supervisor must acquire its own flock.
    The caller must wait for healthy API and migration inventory before
    leaving this window and must not start a different container on retry.
    """
    admission = qualify_bound_ssd_backend_start(config, deps, public_der, entry, descriptors)
    container = admission['container']['container_id']
    marker = CONFIG_PATH.parent / 'maintenance' / 'maintenance.inhibit'
    with ssd_backend_startup_lease(marker, admission['marker_identity'], container,
                                   operation_id=entry['ssd_operation_id'], reclaim_pristine=True):
        require(qualify_bound_ssd_backend_start(config, deps, public_der, entry, descriptors)
                == admission, 'SSD prepared backend changed while issuing startup lease')
        yield container
        verify_ssd_rollback_locks(descriptors)
        require(read_bundle_journal(ssd_recovery=True, dispatch_only=True) == entry,
                'SSD backend startup journal changed before revocation')


def start_bound_ssd_backend_once(config, deps, public_der, entry, descriptors, *,
                                 expected_database=None, expected_backend=None):
    """Start only the fresh candidate backend under its verified live lease.

    Not a replay operation: a previously started container must be reconciled
    by a separate reader of live state, never by starting it again. Keep the
    grant through readiness and exact post-migration inventory checks. This
    helper does not publish ingress or clear the maintenance inhibitor.
    """
    require(type(entry) is dict and entry.get('step') == 'APPLICATION',
            'SSD backend start requires durable APPLICATION journal')
    proof = verify_ssd_forward_startup(config, deps, public_der, entry, descriptors)
    candidate, _ = verify_local_deployment(config, deps, public_der)
    require(candidate['manifest_sha256'] == entry['candidate'],
            'SSD application deployment changed')
    project, runtime_hash = verify_recovery_runtime(config, public_der, signed_updates=True)
    require(runtime_hash == entry['candidate_runtime_sha256'],
            'SSD application runtime changed')
    receipt = proof['upload_contract']
    before = qualify_upload_runtime(
        config, deps, candidate, project, roles=('db',), expected_receipt=receipt)
    require(before['manifest_sha256'] == entry['candidate']
            and before['runtime_sha256'] == runtime_hash and before['project'] == project
            and before['upload'] == receipt and set(before['containers']) == {'db'},
            'SSD application database admission changed')
    if expected_database is not None:
        require(before['containers']['db'] == expected_database,
                'SSD application cannot start against a different database')
    compatibility = load_signed_module(config, candidate, 'update-compatibility.py')
    require(callable(compatibility.get('check_applied_migrations')),
            'SSD application candidate lacks migration inventory check')

    with ssd_candidate_backend_start_window(config, deps, public_der, entry, descriptors) as container:
        if expected_backend is not None:
            require(container == expected_backend['container_id']
                    and qualify_bound_ssd_backend_start(config, deps, public_der, entry, descriptors)
                        ['container'] == expected_backend, 'SSD forward backend differs from its binding')
        if expected_database is not None:
            require(qualify_upload_runtime(
                config, deps, candidate, project, roles=('db',), expected_receipt=receipt)
                == before, 'bound database changed while issuing startup lease')
        docker = docker_prefix(config)
        deadline = time.monotonic() + 300
        result = check_output(config, deps, docker + ['start', container], timeout=60)
        require(result == container, 'SSD backend Docker start identity mismatch')
        while True:
            verify_ssd_rollback_locks(descriptors)
            require(read_bundle_journal(ssd_recovery=True, dispatch_only=True) == entry,
                    'SSD backend journal changed during startup')
            require(time.monotonic() < deadline, 'SSD backend readiness deadline exceeded')
            state = check_output(config, deps, docker + [
                'container', 'inspect', '--format',
                '{{.Id}}\n{{.State.Status}} {{.State.Health.Status}} '
                '{{.State.Restarting}} {{.State.Paused}}', container,
            ], timeout=10).splitlines()
            if state == [container, 'running healthy false false']:
                break
            require(state == [container, 'running starting false false'],
                    'SSD backend startup failed or identity changed')
            time.sleep(min(0.5, max(0.0, deadline - time.monotonic())))
        healthy = qualify_upload_runtime(
            config, deps, candidate, project, roles=('db', 'backend'), expected_receipt=receipt)
        require(healthy['manifest_sha256'] == entry['candidate']
                and healthy['runtime_sha256'] == runtime_hash and healthy['project'] == project
                and healthy['upload'] == receipt and set(healthy['containers']) == {'db', 'backend'}
                and healthy['containers']['db'] == before['containers']['db']
                and healthy['containers']['backend']['container_id'] == container,
                'SSD readiness does not match the authorized database and backend')
        exact = {} if expected_database is None else {
            'candidate_authority': candidate, 'database_container': expected_database['container_id'],
        }
        check_applied_history(config, deps, compatibility, candidate, upload_receipt=receipt, **exact)
        if expected_database is not None:
            require(qualify_upload_runtime(config, deps, candidate, project, roles=('db', 'backend'),
                                           expected_receipt=receipt) == healthy,
                    'bound database/backend changed while reading migrations')
        require(verify_ssd_forward_startup(config, deps, public_der, entry, descriptors) == proof,
                'SSD backend startup authority changed after migrations')
        return healthy['containers']


def start_ssd_application_with_bound_database(config, deps, public_der, entry, descriptors, *,
                                               expected_backend=None):
    """Use only the database durably confirmed by DATABASE for a fresh backend."""
    require(type(entry) is dict and entry.get('step') == 'APPLICATION',
            'SSD database handoff requires durable APPLICATION journal')
    authority = qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
    candidate, _, project, receipt, disk = authority
    state, database = inspect_bound_ssd_database(
        config, deps, entry, candidate, project, receipt, disk)
    path = ssd_forward_db_binding_path(entry)
    verify_deployment_parents(path)
    body = ssd_forward_db_binding_bytes(entry, project, disk, database)
    require(state == 'healthy' and read_upload_config_bytes(path, 0o600, 4096) == body,
            'SSD application database binding differs from the DATABASE receipt')
    expected = {} if expected_backend is None else {'expected_backend': expected_backend}
    result = start_bound_ssd_backend_once(
        config, deps, public_der, entry, descriptors, expected_database=database, **expected)
    require(qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
            == authority and inspect_bound_ssd_database(
                config, deps, entry, candidate, project, receipt, disk) == ('healthy', database)
            and read_upload_config_bytes(path, 0o600, 4096) == body and result['db'] == database,
            'SSD application database identity changed after backend startup')
    return result


def drive_ssd_forward_startup(config, deps, public_der, entry, descriptors, reconcile):
    """Drive recorded phases with trusted, idempotent reconciliations.

    Each adapter must inspect the exact candidate before acting and return
    True only after verification, including when a previous run already
    completed its side effect. A journal phase is not proof of that side
    effect: recovery re-enters the current phase, never the preceding one.
    COMPLETE records startup qualification only. Publication, installed-lock
    changes and inhibitor removal are a separate finalization.
    """
    require(type(entry) is dict and entry.get('step') in SSD_FORWARD_PHASES
            and type(reconcile) is dict and set(reconcile) == set(SSD_FORWARD_PHASES[:-1])
            and all(callable(action) for action in reconcile.values()),
            'invalid SSD forward reconciliation contract')
    current = dict(entry)
    for phase in SSD_FORWARD_PHASES[SSD_FORWARD_PHASES.index(current['step']):]:
        require(current['step'] == phase, 'SSD forward phase changed')
        if phase == 'COMPLETE':
            verify_ssd_forward_startup(config, deps, public_der, current, descriptors)
            return current
        report_update_phase(current['candidate'], deps, {
            'DATABASE': 'START_DATABASE', 'APPLICATION': 'START_SERVICES', 'INGRESS': 'START_INGRESS',
        }[phase])
        with timed_update_stage('SSD_FORWARD_' + phase):
            proof = verify_ssd_forward_startup(config, deps, public_der, current, descriptors)
            require(reconcile[phase](dict(current), json.loads(canonical(proof))) is True,
                    'SSD forward phase not confirmed: ' + phase)
            require(verify_ssd_forward_startup(config, deps, public_der, current, descriptors) == proof,
                    'SSD forward authority changed during phase: ' + phase)
            current = advance_ssd_forward_journal(
                current, SSD_FORWARD_PHASES[SSD_FORWARD_PHASES.index(phase) + 1], descriptors)
    raise Refusal('SSD forward transaction ended without COMPLETE')


def drive_ssd_forward_with_database(config, deps, public_der, entry, descriptors, *,
                                    application, ingress):
    """Use the concrete DB adapter and explicitly supplied later-phase adapters.

    The install/resume entry points must not use this until application,
    ingress and durable finalization are all qualified.
    """
    def database(current, _proof):
        if not os.path.lexists(ssd_forward_db_binding_path(current)):
            stop_original_ssd_database(config, deps, public_der, current, descriptors)
            with ssd_database_stage('PREPARE_DB'):
                prepare_bound_ssd_database(config, deps, public_der, current, descriptors)
        with ssd_database_stage('BIND_START_DB'):
            return bool(reconcile_bound_ssd_database(config, deps, public_der, current, descriptors))

    return drive_ssd_forward_startup(config, deps, public_der, entry, descriptors, {
        'DATABASE': database,
        'APPLICATION': application,
        'INGRESS': ingress,
    })


SSD_APP_ROLES = ('preview-worker', 'backend', 'frontend')


def ssd_forward_role_path(entry, role):
    require(role in (*SSD_APP_ROLES, 'ingress'), 'invalid SSD forward role')
    return BASE_DIR / 'status' / ('ssd-forward-' + role + '-' + entry['candidate'] + '.json')


def ssd_forward_role_bytes(entry, role, project, service):
    return (canonical({'format': 'homecloud-ssd-forward-service-v1',
                       'entry': dict(entry, step='INGRESS' if role == 'ingress' else 'APPLICATION'),
                       'project': project, 'role': role, 'service': service}) + '\n').encode()


def inspect_bound_ssd_service(config, deps, entry, authority, role, *, mode='reconcile'):
    candidate, _, project, receipt, _ = authority
    report = qualify_upload_runtime(
        config, deps, candidate, project, roles=(role,), expected_receipt=receipt,
        forward_service=mode,
    )
    require(report['manifest_sha256'] == entry['candidate']
            and report['runtime_sha256'] == entry['candidate_runtime_sha256']
            and report['project'] == project and report['upload'] == receipt
            and set(report['containers']) == {role}, 'SSD forward service runtime changed')
    service = dict(report['containers'][role])
    return service.pop('forward_state'), service


def prepare_bound_ssd_service(config, deps, public_der, entry, descriptors, role, authority):
    candidate, _, _, upload, _ = authority
    proof = verify_ssd_forward_startup(config, deps, public_der, entry, descriptors)
    capture_raw = read_upload_config_bytes(checkpoint_directory(entry['candidate']) / 'capture.json',
                                           0o600, 4096)
    require(hashlib.sha256(capture_raw).hexdigest() == proof['capture_sha256'],
            'SSD forward service capture changed')
    old = json.loads(capture_raw, object_pairs_hook=unique_upload_json)['service_identities'].get(role)
    path = ssd_forward_role_path(entry, role)
    verify_deployment_parents(path)
    argv = compose_command(config, upload_receipt=upload)
    docker = docker_prefix(config)

    def selected():
        result = check_output(config, deps, argv + ['ps', '--all', '-q', role], timeout=15)
        require(not result or HASH.fullmatch(result), 'SSD forward Compose selection ambiguous')
        return result

    def confirm(expected):
        require(not os.path.lexists(path), 'SSD forward service already bound')
        require(qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
                == authority and selected() == expected, 'SSD forward preparation authority changed')

    present = selected()
    confirm(present)
    if not present or (old and present == old[0]):
        if present:
            original = check_output(config, deps, docker + [
                'container', 'inspect', '--format',
                '{{.Id}}\n{{.Image}}\n{{.State.Status}} {{.State.Running}} '
                '{{.State.Paused}} {{.State.Restarting}}', present,
            ], timeout=15).splitlines()
            require(original == [*old, 'exited false false false'],
                    'SSD forward original is not the exact stopped service')
        confirm(present)
        check_output(config, deps, argv + [
            'up', '--no-start', '--no-build', '--pull', 'never', '--no-deps',
            '--force-recreate' if present else '--no-recreate', role,
        ], timeout=120)
    state, service = inspect_bound_ssd_service(config, deps, entry, authority, role, mode='prepare')
    require(state in ('created', 'created-armed') and (not old or old[0] != service['container_id']),
            'SSD forward service must be new and never started')
    confirm(service['container_id'])
    if state == 'created-armed':
        result = check_output(config, deps, docker + [
            'update', '--restart=no', service['container_id'],
        ], timeout=30)
        require(result == service['container_id'], 'SSD forward service disarm identity mismatch')
    require(inspect_bound_ssd_service(config, deps, entry, authority, role) == ('created', service),
            'SSD forward preparation differs after disabling restarts')
    confirm(service['container_id'])
    return service


def reconcile_bound_ssd_service(config, deps, public_der, entry, descriptors, role):
    require(type(entry) is dict and ((entry.get('step') == 'APPLICATION' and role in SSD_APP_ROLES)
            or (entry.get('step') == 'INGRESS' and role == 'ingress')),
            'SSD forward service phase does not permit this role')
    authority = qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
    _, _, project, _, _ = authority
    path = ssd_forward_role_path(entry, role)
    verify_deployment_parents(path)
    if not os.path.lexists(path):
        prepare_bound_ssd_service(config, deps, public_der, entry, descriptors, role, authority)
    state, service = inspect_bound_ssd_service(config, deps, entry, authority, role)
    body = ssd_forward_role_bytes(entry, role, project, service)
    if not os.path.lexists(path):
        require(state == 'created', 'SSD forward service started without a durable binding')
        publish_ssd_rollback_file(path, body)

    def confirm():
        verify_ssd_rollback_locks(descriptors)
        require(read_bundle_journal(ssd_recovery=True, dispatch_only=True) == entry,
                'SSD forward service journal changed')
        require(read_upload_config_bytes(path, 0o600, 4096) == body,
                'SSD forward service binding differs')

    confirm()
    if state == 'created':
        require(qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
                == authority and inspect_bound_ssd_service(config, deps, entry, authority, role)
                == ('created', service), 'SSD forward service changed before start')
        confirm()
        if role == 'backend':
            report = start_ssd_application_with_bound_database(
                config, deps, public_der, entry, descriptors, expected_backend=service)
            require(report['backend'] == service, 'SSD forward backend start changed binding')
        else:
            result = check_output(config, deps, docker_prefix(config) + [
                'start', service['container_id'],
            ], timeout=60)
            require(result == service['container_id'], 'SSD forward Docker start identity mismatch')
        state = 'starting'
    deadline = time.monotonic() + 300
    while state != 'healthy':
        confirm()
        require(state == 'starting' and time.monotonic() < deadline,
                'SSD forward service startup deadline exceeded or unexpected state')
        state, observed = inspect_bound_ssd_service(config, deps, entry, authority, role)
        require(observed == service, 'SSD forward service identity changed during startup')
        if state != 'healthy':
            time.sleep(min(0.5, max(0.0, deadline - time.monotonic())))
    require(qualify_ssd_database_authority(config, deps, public_der, entry, descriptors) == authority
            and inspect_bound_ssd_service(config, deps, entry, authority, role) == ('healthy', service),
            'SSD forward service changed after readiness')
    confirm()
    return service


def ssd_candidate_app_roles(config, deps, authority):
    _, _, project, upload, _ = authority
    argv = compose_command(config, upload_receipt=upload)
    rendered = json.loads(check_output(config, deps, argv + ['config', '--format', 'json']))
    require(type(rendered) is dict and rendered.get('name') == project
            and type(rendered.get('services')) is dict, 'invalid SSD forward project')
    roles = set(rendered['services'])
    base = {'db', 'backend', 'frontend', 'ingress'}
    if _APPEND_ROLE in roles:
        require(external_binding_has_append(qualified_external_compose(config)),'unqualified auxiliary writer')
        roles.remove(_APPEND_ROLE)
    require(roles in (base, base | {'preview-worker'}), 'invalid SSD forward service topology')
    return tuple(role for role in SSD_APP_ROLES if role in roles)


def verify_ssd_application_ready(config, deps, public_der, entry, descriptors):
    authority = qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
    candidate, _, project, upload, disk = authority
    state, database = inspect_bound_ssd_database(config, deps, entry, candidate, project, upload, disk)
    require(state == 'healthy' and read_upload_config_bytes(
        ssd_forward_db_binding_path(entry), 0o600, 4096) ==
        ssd_forward_db_binding_bytes(entry, project, disk, database),
        'SSD forward application database does not match the DATABASE binding')
    services = {'db': database}

    def observe(role):
        state, service = inspect_bound_ssd_service(config, deps, entry, authority, role)
        require(state == 'healthy' and read_upload_config_bytes(
            ssd_forward_role_path(entry, role), 0o600, 4096) ==
            ssd_forward_role_bytes(entry, role, project, service),
            'SSD forward application service does not match its durable binding: ' + role)
        return service

    roles = ssd_candidate_app_roles(config, deps, authority)
    for role in roles:
        services[role] = observe(role)
    compatibility = load_signed_module(config, candidate, 'update-compatibility.py')
    require(callable(compatibility.get('check_applied_migrations')),
            'SSD forward application lacks signed migration inventory check')
    check_applied_history(config, deps, compatibility, candidate, upload_receipt=upload,
                          candidate_authority=candidate, database_container=database['container_id'])
    require(qualify_ssd_database_authority(config, deps, public_der, entry, descriptors) == authority
            and inspect_bound_ssd_database(config, deps, entry, candidate, project, upload, disk)
                == ('healthy', database)
            and all(observe(role) == services[role] for role in roles),
            'SSD forward application changed while checking migrations')
    return services


def reconcile_ssd_forward_application(config, deps, public_der, entry, descriptors):
    authority = qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
    roles = ssd_candidate_app_roles(config, deps, authority)
    for role in roles:
        phase = {'preview-worker': 'START_PREVIEW_WORKER', 'backend': 'START_BACKEND',
                 'frontend': 'START_FRONTEND'}[role]
        report_update_phase(entry['candidate'], deps, phase)
        with timed_update_stage(phase):
            reconcile_bound_ssd_service(config, deps, public_der, entry, descriptors, role)
    report_update_phase(entry['candidate'], deps, 'VERIFY_APPLICATION')
    with timed_update_stage('VERIFY_APPLICATION'):
        return bool(verify_ssd_application_ready(config, deps, public_der, entry, descriptors))


def reconcile_ssd_forward_ingress(config, deps, public_der, entry, descriptors):
    before = verify_ssd_application_ready(config, deps, public_der, entry, descriptors)
    ingress = reconcile_bound_ssd_service(config, deps, public_der, entry, descriptors, 'ingress')
    smoke_https(config, deps)
    authority = qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
    require(verify_ssd_application_ready(config, deps, public_der, entry, descriptors) == before
            and inspect_bound_ssd_service(config, deps, entry, authority, 'ingress')
                == ('healthy', ingress), 'SSD forward ingress changed during HTTPS qualification')
    return True


def drive_ssd_candidate_to_completion(config, deps, public_der, entry, descriptors):
    """Qualification-only forward driver: COMPLETE is not installation."""
    def application(current, _):
        return reconcile_ssd_forward_application(config, deps, public_der, current, descriptors)

    def ingress(current, _):
        return reconcile_ssd_forward_ingress(config, deps, public_der, current, descriptors)

    return drive_ssd_forward_with_database(
        config, deps, public_der, entry, descriptors, application=application, ingress=ingress)


def ssd_terminal_receipt_path(entry):
    return BASE_DIR / 'status' / ('ssd-forward-final-' + entry['candidate'] + '.json')


def ssd_retired_journal_path(entry):
    return BASE_DIR / 'status' / ('ssd-forward-completed-' + entry['candidate'] + '.json')


def qualify_ssd_terminal_state(config, deps, public_der, entry, descriptors, *, retired, published):
    """Match live services and both signed generations to the completed journal."""
    proof = verify_ssd_forward_startup(config, deps, public_der, entry, descriptors,
                                       finalizing=published, retired=retired)
    candidate, payload = verify_local_deployment(config, deps, public_der)
    root = Path(config['compose_project_dir'])
    stage = root.parent / '.homecloud-updater' / entry['candidate']
    old_config = dict(config, compose_project_dir=str(stage / 'previous'),
                      runtime_env=str(stage / ROLLBACK_RUNTIME))
    previous, old_payload = verify_local_deployment(old_config, deps, public_der)
    project, runtime_hash = verify_recovery_runtime(config, public_der, signed_updates=True)
    require(candidate['manifest_sha256'] == entry['candidate']
            and previous['manifest_sha256'] == entry['previous']
            and runtime_hash == entry['candidate_runtime_sha256'],
            'SSD terminal signed generation changed')
    upload = proof['upload_contract']
    raw = read_upload_config_bytes(checkpoint_directory(entry['candidate']) / 'capture.json',
                                   0o600, 4096)
    require(hashlib.sha256(raw).hexdigest() == proof['capture_sha256'],
            'SSD terminal capture changed')
    capture = json.loads(raw, object_pairs_hook=unique_upload_json)
    marker = capture['marker_identity']
    if not published:
        verify_ssd_application_ready(config, deps, public_der, entry, descriptors)
        authority = qualify_ssd_database_authority(config, deps, public_der, entry, descriptors)
        observed, _ = inspect_bound_ssd_service(config, deps, entry, authority, 'ingress')
        require(observed == 'healthy', 'SSD terminal ingress is not qualified')

    def visible():
        report = qualify_upload_runtime(config, deps, candidate, project, expected_receipt=upload)
        require(report['manifest_sha256'] == entry['candidate'] and report['runtime_sha256'] == runtime_hash
                and report['project'] == project and report['upload'] == upload,
                'SSD terminal live runtime changed')
        return report['containers']

    services = visible()
    signed_ssd_terminal_restart_policies(config, deps, project, upload, set(services))
    _, inventory, inventory_raw = read_upload_lifecycle_inventory()
    pgdata = Path(inventory['ssd']['data'])
    observed = pgdata.lstat()
    require(hashlib.sha256(inventory_raw).hexdigest() == upload['inventory_sha256']
            and pgdata.resolve(strict=True) == pgdata and stat.S_ISDIR(observed.st_mode),
            'SSD terminal database location changed')
    disk = (observed.st_dev, observed.st_ino, *capture['service_identities']['db'])
    require(read_upload_config_bytes(ssd_forward_db_binding_path(entry), 0o600, 4096)
            == ssd_forward_db_binding_bytes(entry, project, disk, services['db']),
            'SSD terminal database differs from its forward binding')
    for role, service in services.items():
        if role != 'db':
            require(read_upload_config_bytes(ssd_forward_role_path(entry, role), 0o600, 4096)
                    == ssd_forward_role_bytes(entry, role, project, service),
                    'SSD terminal service differs from its forward binding: ' + role)
    compatibility = load_signed_module(config, candidate, 'update-compatibility.py')
    require(callable(compatibility.get('check_applied_migrations')),
            'SSD terminal lacks signed migration inventory check')
    check_applied_history(config, deps, compatibility, candidate, upload_receipt=upload,
                          candidate_authority=candidate, database_container=services['db']['container_id'])
    smoke_https(config, deps)
    require(visible() == services and os.path.samestat(observed, pgdata.lstat())
            and verify_ssd_forward_startup(config, deps, public_der, entry, descriptors,
                                           finalizing=published, retired=retired) == proof,
            'SSD terminal authority changed during qualification')
    return ({'format': 'homecloud-ssd-terminal-v1', 'entry': entry, 'project': project,
             'services': services, 'marker': marker, 'upload_contract': upload,
             'candidate_payload_sha256': hashlib.sha256(payload).hexdigest(),
             'proof_sha256': hashlib.sha256(canonical(proof).encode()).hexdigest()},
            payload, previous, candidate, old_payload)


def signed_ssd_terminal_restart_policies(config, deps, project, upload, roles):
    argv = compose_command(config, upload_receipt=upload)
    rendered = json.loads(check_output(config, deps, argv + ['config', '--format', 'json']))
    require(type(rendered) is dict and rendered.get('name') == project
            and type(rendered.get('services')) is dict
            and (set(rendered['services']) == roles or (set(rendered['services']) == roles | {_APPEND_ROLE}
                and external_binding_has_append(qualified_external_compose(config)))), 'SSD terminal restart topology changed')
    policies = {role: service.get('restart', 'no') for role, service in rendered['services'].items() if role in roles}
    require(all(value in ('no', 'unless-stopped') for value in policies.values()),
            'unqualified SSD terminal restart policy')
    return policies


def restore_ssd_terminal_restart_policies(config, deps, binding, candidate):
    """Only restore policies from the signed Compose model, never recreate."""
    project = binding['project']
    upload = binding['upload_contract']
    services = binding['services']
    docker = docker_prefix(config)
    policies = signed_ssd_terminal_restart_policies(config, deps, project, upload, set(services))

    def verify():
        require(qualify_upload_runtime(config, deps, candidate, project, expected_receipt=upload)
                ['containers'] == services, 'SSD terminal restart container identity changed')

    def read_policy(container):
        return json.loads(check_output(config, deps, docker + [
            'container', 'inspect', '--format', '{{json .HostConfig.RestartPolicy}}', container,
        ], timeout=15))

    for role in ('db', *SSD_APP_ROLES, 'ingress'):
        if role not in services:
            continue
        service = services[role]
        container = service['container_id']
        desired = policies[role]
        expected = {'Name': desired, 'MaximumRetryCount': 0}
        verify()
        actual = read_policy(container)
        if actual != expected:
            require(actual == {'Name': 'no', 'MaximumRetryCount': 0},
                    'foreign SSD terminal restart policy')
            result = check_output(config, deps, docker + [
                'update', '--restart=' + desired, container,
            ], timeout=30)
            require(result == container and read_policy(container) == expected,
                    'SSD terminal restart policy publication failed')
    verify()


def finalize_ssd_candidate(config, deps, public_der, entry, descriptors):
    """Replay terminal writes, without making install/resume operational.

    COMPLETE proves startup, not installation. Persist the finalization
    authority before changing the lock or lifting the inhibitor. Keep the
    retired journal and receipt as evidence; never erase the rollback kit.
    """
    ssd_rollback_entry_keys(entry, published=True, recovery=True, dispatch_only=True)
    require(entry['step'] == 'COMPLETE', 'SSD terminal finalization requires COMPLETE')
    verify_ssd_rollback_locks(descriptors)
    terminal = ssd_terminal_receipt_path(entry)
    retired_path = ssd_retired_journal_path(entry)
    status_path = BASE_DIR / 'status' / 'current.json'
    for path in (terminal, retired_path, status_path):
        verify_deployment_parents(path)
    active = journal_exists()
    retired = os.path.lexists(retired_path)
    published = os.path.lexists(terminal)
    require((active ^ retired) and (not retired or published),
            'SSD terminal journal authority ambiguous')
    record = read_upload_config_bytes(journal_path() if active else retired_path, 0o600, 16384)
    require(json.loads(record, object_pairs_hook=unique_upload_json) == entry,
            'SSD terminal journal differs')
    if not os.path.lexists(checkpoint_intent()):
        # After retirement there is no permission to mutate a newer installation.
        require(retired, 'SSD terminal checkpoint intent disappeared before retirement')
        receipt = json.loads(read_upload_config_bytes(terminal, 0o600, 16384),
                             object_pairs_hook=unique_upload_json)
        current, current_payload = verify_local_deployment(config, deps, public_der)
        status = read_json_root(status_path, 0o640, GID, 4096)
        require(receipt.get('entry') == entry and current['manifest_sha256'] == entry['candidate']
                and receipt.get('candidate_payload_sha256') == hashlib.sha256(current_payload).hexdigest()
                and read_installed_lock() == (current, current_payload)
                and status.get('manifestSha256') == entry['candidate']
                and status.get('status') == 'INSTALLED' and status.get('phase') == 'COMPLETE',
                'SSD historical terminal receipt does not match installed generation')
        return True

    report_update_phase(entry['candidate'], deps, 'VERIFY_HEALTH')
    with timed_update_stage('VERIFY_HEALTH'):
        binding, payload, previous, candidate, old_payload = qualify_ssd_terminal_state(
            config, deps, public_der, entry, descriptors, retired=retired, published=published)
    report_update_phase(entry['candidate'], deps, 'COMMIT_STATE')
    marker = CONFIG_PATH.parent / 'maintenance' / 'maintenance.inhibit'
    body = (canonical(binding) + '\n').encode()
    original_result = (previous, old_payload)
    candidate_result = (candidate, payload)

    def verify_journal():
        verify_ssd_rollback_locks(descriptors)
        require(journal_exists() is active and os.path.lexists(retired_path) is retired
                and read_upload_config_bytes(journal_path() if active else retired_path, 0o600, 16384)
                    == record, 'SSD terminal journal changed')
        intent, _ = read_checkpoint_intent()
        require(intent['candidate'] == entry['candidate'] and intent['previous'] == entry['previous'],
                'SSD terminal checkpoint intent changed')

    def current_status():
        if not os.path.lexists(status_path):
            return {}
        status = read_json_root(status_path, 0o640, GID, 4096)
        require(status.get('format') == STATUS_FORMAT
                and status.get('manifestSha256') == entry['candidate'],
                'foreign SSD terminal status')
        return status

    verify_journal()
    current_status()
    installed = read_installed_lock()
    if not published:
        require(installed == original_result and not retired,
                'SSD terminal receipt required before installed lock changes')
        verify_ssd_restart_inhibitor(marker, binding['marker'],
                                 operation_id=entry['ssd_operation_id'], running=False)
        publish_ssd_rollback_file(terminal, body)
    require(read_upload_config_bytes(terminal, 0o600, 16384) == body,
            'SSD terminal receipt differs')
    if os.path.lexists(marker):
        verify_ssd_restart_inhibitor(marker, binding['marker'],
                                 operation_id=entry['ssd_operation_id'], running=False)
    else:
        require(published and installed == candidate_result,
                'SSD terminal inhibitor disappeared before candidate binding')
    if installed == original_result:
        verify_journal()
        write_installed_lock(payload)
    require(read_installed_lock() == candidate_result, 'SSD terminal candidate lock not durable')
    external=qualified_external_compose(config,candidate) if _nfs_profile_present(CONFIG_PATH.parent/EXTERNAL_NFS_APPEND_PROFILE_NAME) else None
    if external_binding_has_append(external):
        # Base DB/app services already proved ready. Writer is auxiliary and must
        # register the new generation under the still owned durable inhibitor.
        verify_journal()
        if os.path.lexists(marker):
            verify_ssd_restart_inhibitor(marker,binding['marker'],operation_id=entry['ssd_operation_id'],running=False)
            start_registered_append_writer(config,deps,candidate,binding['project'],external)
        else:register_qualified_append_generation(config,deps,candidate,binding['project'],external)

    if os.path.lexists(marker):
        verify_journal()
        verify_ssd_restart_inhibitor(marker, binding['marker'],
                                 operation_id=entry['ssd_operation_id'], running=False)
        marker.unlink()
        fsync_dir(marker.parent)
    verify_ssd_restart_inhibitor(marker, binding['marker'],
                                 operation_id=entry['ssd_operation_id'], running=True)
    restore_ssd_terminal_restart_policies(config, deps, binding, candidate)
    verify_journal()
    require(read_upload_config_bytes(terminal, 0o600, 16384) == body
            and read_installed_lock() == candidate_result, 'SSD terminal binding changed')
    status = current_status()
    if (status.get('status'), status.get('phase')) != ('INSTALLED', 'COMPLETE'):
        require(active, 'SSD terminal status missing after journal retirement')
        publish_status(entry['candidate'], 'INSTALLED', 'COMPLETE', deps)
    status = current_status()
    require((status.get('status'), status.get('phase')) == ('INSTALLED', 'COMPLETE'),
            'SSD terminal status not durable')
    verify_journal()
    if active:
        os.rename(journal_path(), retired_path)
        fsync_dir(retired_path.parent)
    require(not journal_exists() and read_upload_config_bytes(retired_path, 0o600, 16384) == record,
            'SSD terminal journal retirement differs')
    clear_checkpoint_intent()
    require(not os.path.lexists(checkpoint_intent()), 'SSD terminal checkpoint retirement failed')
    if os.path.lexists(site_edge_active_path()):
        try:
            with timed_update_stage('PUBLIC_READY'):
                open_active_site_edge(config,deps,descriptors)
        except (Refusal,OSError,subprocess.SubprocessError):
            print('SITE_EDGE_READY_RETRY',file=sys.stderr)
    return True


def execute_bound_ssd_forward_transaction(config, deps, public_der, identity, descriptors):
    """Exercise all concrete forward stages on a qualified, isolated instance.

    This is not an install/resume entry point. Production SSD ON stays closed
    until real Docker and disk crash tests qualify the exact signed worker
    and the permanent launcher's terminal handoff together.
    """
    require(type(identity) is str and HASH.fullmatch(identity), 'invalid SSD transaction identity')
    verify_ssd_rollback_locks(descriptors)
    if journal_exists():
        entry = read_bundle_journal(ssd_recovery=True, dispatch_only=True)
    else:
        retired = ssd_retired_journal_path({'candidate': identity})
        verify_deployment_parents(retired)
        entry = json.loads(read_upload_config_bytes(retired, 0o600, 16384),
                           object_pairs_hook=unique_upload_json)
        require(type(entry) is dict and entry.get('step') == 'COMPLETE',
                'SSD retired transaction is not COMPLETE')
    ssd_rollback_entry_keys(entry, published=True, recovery=True, dispatch_only=True)
    require(entry['candidate'] == identity and entry['step'] != 'ROLLBACK_DEPLOY',
            'SSD forward driver refuses foreign or rolling-back transaction')
    if not os.path.lexists(ssd_terminal_receipt_path(entry)):
        if entry['step'] == 'DEPLOY':
            report_update_phase(identity, deps, 'APPLY_DEPLOYMENT')
            with timed_update_stage('APPLY_DEPLOYMENT'):
                entry = transition_ssd_pre_database_deployment(
                    config, deps, public_der, entry, descriptors)
                entry = publish_ssd_database_boundary(config, deps, public_der, entry, descriptors)
        entry = drive_ssd_candidate_to_completion(config, deps, public_der, entry, descriptors)
    with timed_update_stage('FINALIZE'):
        return finalize_ssd_candidate(config, deps, public_der, entry, descriptors)


def qualify_ssd_rollback_restart(config, deps, public_der, entry, descriptors, *, running=False):
    """Read-only qualification before/after restoring the previous deployment.

    Does not release maintenance, start writers, or authorize publication. A
    real rollback must hold its writer fence through the separate transition.
    After restart also qualify the live Compose topology and migration history.
    """
    require(type(running) is bool and type(entry) is dict
            and entry.get('step') == 'ROLLBACK_DEPLOY', 'invalid SSD restart transaction phase')
    entry = dict(entry)
    proof = verify_ssd_pre_database_recovery(config, deps, public_der, entry, descriptors)
    root = Path(config['compose_project_dir'])
    stage = root.parent / '.homecloud-updater' / entry['candidate']
    directory = BASE_DIR / 'checkpoints' / entry['candidate']
    runtime_path = Path(config['runtime_env'])
    maintenance = CONFIG_PATH.parent / 'maintenance'
    capture_raw = read_upload_config_bytes(directory / 'capture.json', 0o600, 4096)
    require(hashlib.sha256(capture_raw).hexdigest() == proof['capture_sha256'],
            'SSD restart capture changed')
    capture = json.loads(capture_raw, object_pairs_hook=unique_upload_json)

    def authority():
        verify_ssd_rollback_locks(descriptors)
        require(ssd_rollback_layout(root, stage)[0] == 'PREVIOUS_ACTIVE',
                'SSD restart requires restored previous deployment')
        installed, payload = verify_local_deployment(config, deps, public_der)
        require(installed['manifest_sha256'] == entry['previous']
                and read_installed_lock() == (installed, payload), 'SSD restart installed identity changed')
        raw = read_upload_config_bytes(runtime_path, 0o600, 65536)
        require(hashlib.sha256(raw).hexdigest() == entry['runtime_sha256'],
                'SSD restart requires original runtime')
        project, runtime_hash = verify_recovery_runtime(config, public_der, signed_updates=True)
        require(runtime_hash == entry['runtime_sha256'], 'SSD restart runtime changed')
        binding = read_ssd_startup_binding(config, installed)
        external = qualified_external_compose(config, installed)
        require(external_authority_sha256(external) == proof.get(EXTERNAL_AUTHORITY_KEY),
                'external library checkpoint authority changed before restart')
        require(all(binding[key] == proof[key] for key in binding), 'SSD restart authority changed')
        _, inventory, inventory_raw = read_upload_lifecycle_inventory()
        require(hashlib.sha256(inventory_raw).hexdigest() == binding['upload_contract']['inventory_sha256'],
                'SSD restart inventory changed')
        values = parse_runtime_values(raw)
        require(values.get('COMPOSE_PROJECT_NAME') == project
                and values.get('HDD_STORAGE_DIR') == inventory['hdd']['data']
                and values.get('SSD_DB_DIR') == inventory['ssd']['data'],
                'SSD restart permanent storage mapping changed')
        hdd = Path(inventory['hdd']['data'])
        info = hdd.lstat()
        require(hdd.resolve(strict=True) == hdd and stat.S_ISDIR(info.st_mode)
                and [info.st_dev, info.st_ino] == capture['storage_identity'],
                'SSD restart permanent storage identity changed')
        marker = verify_ssd_restart_inhibitor(maintenance / 'maintenance.inhibit',
                                               capture['marker_identity'],
                                 operation_id=entry['ssd_operation_id'], running=running)
        return installed, inventory, project, binding, marker

    initial = authority()
    installed, inventory, project, binding, marker = initial
    storage = load_ssd_restart_storage(config, installed)
    preflight = load_signed_module(config, installed, 'preflight.py', directory='deploy/linux')
    require(callable(preflight.get('check_prepared_upload'))
            and callable(preflight.get('check_config'))
            and isinstance(preflight.get('Refusal'), type), 'SSD restart preflight capability unavailable')
    preflight['command'] = storage['upload_host_probe']

    def physical():
        try:
            storage['assert_no_restore_in_progress'](maintenance)
            result = storage['qualify_upload_physical'](inventory, preflight)
            require(result == proof['upload_physical'], 'SSD restart physical identity changed')
            return result
        except (storage['StorageError'], preflight['Refusal']) as error:
            raise Refusal('SSD restart physical qualification refused') from error

    observed = physical()
    argv = compose_command(
        config, upload_receipt=binding['upload_contract'])

    def render():
        config_json = json.loads(check_output(config, deps, argv + ['config', '--format', 'json']))
        require(type(config_json) is dict and config_json.get('name') == project,
                'SSD restart Compose project changed')
        try:
            preflight['check_config'](config_json, inventory)
        except preflight['Refusal'] as error:
            raise Refusal('SSD restart Compose admission refused') from error
        return hashlib.sha256(canonical(config_json).encode()).hexdigest()

    compose_hash = render()
    runtime = None
    if running:
        runtime = qualify_upload_runtime(config, deps, installed, project)
        require(runtime['manifest_sha256'] == entry['previous']
                and runtime['runtime_sha256'] == entry['runtime_sha256']
                and runtime['project'] == project and runtime['upload'] == binding['upload_contract'],
                'SSD restart live runtime differs from original')
        compatibility = load_signed_module(config, installed, 'update-compatibility.py')
        check_applied_history(config, deps, compatibility, installed,
                              upload_receipt=binding['upload_contract'])
    require(physical() == observed and render() == compose_hash and authority() == initial
            and read_upload_config_bytes(directory / 'capture.json', 0o600, 4096) == capture_raw
            and verify_ssd_pre_database_recovery(config, deps, public_der, entry, descriptors) == proof,
            'SSD restart evidence changed during qualification')
    if running:
        require(qualify_upload_runtime(config, deps, installed, project) == runtime,
                'SSD restart live containers changed during qualification')
    verify_ssd_rollback_locks(descriptors)
    return {'format': 'homecloud-ssd-rollback-restart-v1',
            'phase': 'running' if running else 'inhibited',
            'rollback_sha256': entry['ssd_rollback_sha256'],
            'manifest_sha256': entry['previous'], 'runtime_sha256': entry['runtime_sha256'],
            'compose_sha256': compose_hash, 'upload_physical': observed,
            'startup_gate_sha256': binding['startup_gate_sha256'],
            'maintenance_identity': marker, 'runtime': runtime}


def record_verified_rollback(
    config, identity, previous, backup_id, *,
    candidate_runtime=None, expected_runtime=None,
):
    """Called only after full backup and isolated SQL verification."""

    require(
        HASH.fullmatch(identity)
        and HASH.fullmatch(previous)
        and identity != previous,
        'invalid rollback manifest pair',
    )

    reject_ssd_rollback_evidence(identity)
    directory = checkpoint_directory(identity)
    stage = update_work_dir(config) / identity

    verify_deployment_directory(stage, evidence=True)

    original_runtime = read_deployment_file(
        env_path(config), 0o600,
    )

    if expected_runtime is not None:
        require(
            original_runtime == expected_runtime,
            'source runtime changed after qualification',
        )

    if candidate_runtime is not None:
        require(
            read_deployment_file(stage / 'runtime.env', 0o600)
            == candidate_runtime,
            'candidate runtime changed after qualification',
        )
        parse_runtime_values(candidate_runtime)

    metadata_digest = rollback_metadata(
        directory, previous, backup_id,
        runtime=original_runtime,
    )

    write_private_file(
        stage / ROLLBACK_RUNTIME,
        original_runtime,
    )

    proof = {
        'candidate': identity,
        'previous': previous,
        'backup_id': backup_id,
        'metadata_sha256': metadata_digest,
        'runtime_sha256': hashlib.sha256(
            original_runtime
        ).hexdigest(),
    }

    if candidate_runtime is not None:
        proof['candidate_runtime_sha256'] = hashlib.sha256(
            candidate_runtime
        ).hexdigest()

    write_private_file(
        directory / ROLLBACK_PROOF,
        canonical(proof).encode(),
    )


def retention_roots(config, identity):
    require(
        type(identity) is str and HASH.fullmatch(identity),
        'invalid retention identity',
    )

    checkpoints = BASE_DIR / 'checkpoints'

    verify_deployment_directory(
        checkpoints, evidence=True,
    )

    return {
        'checkpoint': checkpoints / identity,
        'deployment': update_work_dir(config) / identity,
    }


def retention_tree(root):
    """Exact owned tree, without symlinks or nested filesystems."""

    root = Path(root)

    verify_deployment_directory(root, evidence=True)

    require(
        root.resolve(strict=True) == root,
        'noncanonical retained tree',
    )

    root_info = root.lstat()

    # st_dev alone cannot detect a same-device bind mount.
    if sys.platform == 'linux':
        for line in Path('/proc/self/mountinfo').read_text().splitlines():
            raw = line.split()[4]

            mount = Path(re.sub(
                r'\\([0-7]{3})',
                lambda match: chr(int(match.group(1), 8)),
                raw,
            ))

            require(
                mount != root and root not in mount.parents,
                'mount inside retained tree',
            )

    result = {}
    pending = [root]

    while pending:
        path = pending.pop()
        info = path.lstat()
        relative = str(path.relative_to(root))

        require(
            info.st_dev == root_info.st_dev
            and info.st_uid == ROOT_UID
            and not info.st_mode & 0o7022,
            'unsafe retained filesystem object',
        )

        if stat.S_ISDIR(info.st_mode):
            require(
                not os.path.ismount(path),
                'mounted retained directory',
            )

            kind = 'directory'
            pending.extend(path.iterdir())

        elif stat.S_ISREG(info.st_mode):
            require(
                info.st_nlink == 1,
                'linked retained file',
            )

            kind = 'file'

        else:
            raise Refusal('unexpected retained filesystem object')

        result[relative] = [
            info.st_dev, info.st_ino, kind,
        ]

    return result


def verify_rollback_kit(
    config, deps, public_der, entry, *, verify_bytes=False,
    pre_activation=False,
):
    reject_ssd_rollback_evidence(entry['candidate'])
    roots = retention_roots(config, entry['candidate'])

    directory = roots['checkpoint']
    stage = roots['deployment']

    verify_deployment_directory(directory, evidence=True)
    verify_deployment_directory(stage, evidence=True)

    proof = read_json_root(
        directory / ROLLBACK_PROOF,
        0o600, ROOT_GID, 4096,
    )

    require(
        set(proof) in (
            {
                'candidate', 'previous', 'backup_id',
                'metadata_sha256', 'runtime_sha256',
            },
            {
                'candidate', 'previous', 'backup_id',
                'metadata_sha256', 'runtime_sha256',
                'candidate_runtime_sha256',
            },
        )
        and all(
            proof[key] == entry[key]
            for key in ('candidate', 'previous', 'backup_id')
        )
        and all(
            type(proof[key]) is str and HASH.fullmatch(proof[key])
            for key in ('metadata_sha256', 'runtime_sha256')
        ),
        'rollback proof identity mismatch',
    )

    if 'candidate_runtime_sha256' in entry:
        require(
            all(proof.get(key) == entry[key] for key in (
                'runtime_sha256', 'candidate_runtime_sha256',
            )),
            'rollback proof differs from durable journal',
        )

    runtime = read_deployment_file(
        stage / ROLLBACK_RUNTIME, 0o600,
    )

    require(
        rollback_metadata(
            directory, entry['previous'], entry['backup_id'],
            verify_bytes=verify_bytes,
            runtime=runtime,
        ) == proof['metadata_sha256'],
        'rollback proof metadata changed',
    )

    require(
        hashlib.sha256(runtime).hexdigest()
        == proof['runtime_sha256'],
        'previous runtime identity changed',
    )

    if 'candidate_runtime_sha256' in proof:
        require(
            type(proof['candidate_runtime_sha256']) is str
            and HASH.fullmatch(proof['candidate_runtime_sha256'])
            and hashlib.sha256(
                read_deployment_file(stage / 'runtime.env', 0o600)
            ).hexdigest() == proof['candidate_runtime_sha256'],
            'retained candidate runtime changed',
        )

    previous_root = stage / 'previous'

    if (
        pre_activation
        and entry['step'] == 'DEPLOY'
        and not previous_root.exists()
    ):
        require(
            (stage / 'repo').is_dir(),
            'missing staged candidate before cutover',
        )
        previous_root = Path(config['compose_project_dir'])

    previous, _ = verify_local_deployment(
        dict(
            config,
            compose_project_dir=str(previous_root),
            runtime_env=str(stage / ROLLBACK_RUNTIME),
        ),
        deps, public_der,
    )

    require(
        previous['manifest_sha256'] == entry['previous'],
        'retained deployment manifest mismatch',
    )

    allowed_checkpoint = (
        set(rollback_names(entry['backup_id']).values())
        | {
            'checkpoint.json',
            'capture.json',
            ROLLBACK_PROOF,
            '.last-success',
            '.last-failure',
        }
    )

    require(
        {path.name for path in directory.iterdir()}
        <= allowed_checkpoint,
        'unexpected file in completed checkpoint',
    )

    allowed_stage = {'previous', 'runtime.env', ROLLBACK_RUNTIME}

    if pre_activation and entry['step'] == 'DEPLOY':
        allowed_stage.add('repo')

    require(
        {path.name for path in stage.iterdir()} <= allowed_stage,
        'unexpected file in completed deployment stage',
    )

    return {
        'candidate': entry['candidate'],
        'previous': entry['previous'],
        'backup_id': entry['backup_id'],
        'trees': {
            role: retention_tree(root)
            for role, root in roots.items()
        },
    }


def read_retention_registry():
    path = retention_registry_path()

    if not path.exists():
        require(not path.is_symlink(), 'unsafe retention registry')
        return None

    value = read_json_root(
        path, 0o600, ROOT_GID, MAX_BODY,
    )

    require(
        set(value) == {'format', 'current', 'obsolete'}
        and value['format'] == RETENTION_FORMAT
        and type(value['obsolete']) is list
        and len(value['obsolete']) <= 1,
        'invalid rollback retention registry',
    )

    entries = [value['current']] + value['obsolete']

    for entry in entries:
        require(
            type(entry) is dict
            and set(entry) == {
                'candidate', 'previous', 'backup_id', 'trees',
            }
            and all(
                type(entry[key]) is str and HASH.fullmatch(entry[key])
                for key in ('candidate', 'previous')
            )
            and entry['candidate'] != entry['previous']
            and type(entry['trees']) is dict
            and set(entry['trees']) == {
                'checkpoint', 'deployment',
            },
            'invalid retained kit descriptor',
        )

        rollback_names(entry['backup_id'])

        for tree in entry['trees'].values():
            require(
                type(tree) is dict and '.' in tree,
                'invalid retained tree inventory',
            )

    require(
        len({entry['candidate'] for entry in entries})
        == len(entries),
        'duplicate rollback retention identity',
    )

    return value


def write_retention_registry(value):
    write_private_file(
        retention_registry_path(),
        canonical(value).encode(),
    )


def remove_registered_tree(root, expected):
    """Crash-resumable removal of a previously registered tree."""

    root = Path(root)
    quarantine = root.with_name('.prune-' + root.name)

    verify_deployment_directory(root.parent, evidence=True)

    require(
        not root.is_symlink()
        and not quarantine.is_symlink(),
        'unsafe retained cleanup path',
    )

    if root.exists():
        require(
            not quarantine.exists(),
            'ambiguous retained cleanup state',
        )

        require(
            retention_tree(root) == expected,
            'completed rollback tree changed before cleanup',
        )

        os.rename(root, quarantine)
        fsync_dir(root.parent)

    if not quarantine.exists():
        # A previous invocation may already have completed removal.
        return

    remaining = retention_tree(quarantine)

    require(
        remaining.get('.') == expected.get('.')
        and all(
            name in expected and expected[name] == identity
            for name, identity in remaining.items()
        ),
        'cleanup contains unregistered filesystem objects',
    )

    require(
        shutil.rmtree.avoids_symlink_attacks,
        'safe recursive removal unavailable',
    )

    shutil.rmtree(quarantine)
    fsync_dir(root.parent)


def cleanup_retention(config, deps, public_der):
    """Called only while holding both normal operation locks."""

    registry = read_retention_registry()

    if registry is None or not registry['obsolete']:
        return

    require(
        not journal_exists()
        and not checkpoint_intent().exists(),
        'active update prevents rollback cleanup',
    )

    assert_no_foreign_operation()

    current = registry['current']
    installed, _ = read_installed_lock()

    require(
        installed['manifest_sha256'] == current['candidate'],
        'current installed manifest differs from retention registry',
    )

    # Validate the protected newer kit before deleting anything.
    require(
        verify_rollback_kit(
            config, deps, public_der, current,
            verify_bytes=True,
        ) == current,
        'last verified rollback kit changed',
    )

    obsolete = registry['obsolete'][0]

    for role, root in retention_roots(
        config, obsolete['candidate'],
    ).items():
        remove_registered_tree(
            root, obsolete['trees'][role],
        )

    write_retention_registry({
        **registry,
        'obsolete': [],
    })

    print('UPDATE_RETENTION_CLEANUP_COMPLETE')


def retry_retention_cleanup(config, deps, public_der):
    try:
        cleanup_retention(config, deps, public_der)
    except Exception:
        # Cleanup failure must not stop a healthy installed stack.
        # The registry retains the exact retry authority.
        print(
            'UPDATE_RETENTION_CLEANUP_PENDING',
            file=sys.stderr,
        )


SSD_RETENTION_FORMAT = 'homecloud-ssd-update-retention-v1'
SSD_RETENTION_LIMIT = 32


def ssd_retention_path():
    return BASE_DIR / 'status' / 'ssd-rollback-retention.json'


def ssd_retention_roots(config, identity):
    """Existing owned paths only; historical inspection must never mkdir."""
    require(type(identity) is str and HASH.fullmatch(identity), 'invalid SSD retention identity')
    return {
        'checkpoint': BASE_DIR / 'checkpoints' / identity,
        'deployment': Path(config['compose_project_dir']).parent / '.homecloud-updater' / identity,
    }


def ssd_retention_pair_present(config, identity):
    return all(os.path.lexists(path) for path in (
        *ssd_retention_roots(config, identity).values(),
        ssd_terminal_receipt_path({'candidate': identity}),
        ssd_retired_journal_path({'candidate': identity}),
    ))


def read_ssd_retired_entry(identity):
    path = ssd_retired_journal_path({'candidate': identity})
    verify_deployment_parents(path)
    raw = read_upload_config_bytes(path, 0o600, 16384)
    entry = json.loads(raw, object_pairs_hook=unique_upload_json)
    ssd_rollback_entry_keys(entry, published=True, recovery=True, dispatch_only=True)
    require(entry['step'] == 'COMPLETE' and entry['candidate'] == identity,
            'SSD retention requires the exact retired COMPLETE journal')
    return entry, raw


def verify_ssd_archived_success(identity):
    """Separate durable user-facing receipt, archived only after retirement."""
    archive = BASE_DIR / 'status' / 'archive'
    verify_deployment_parents(archive)
    verify_deployment_directory(archive, evidence=True)
    found = []
    for path in archive.iterdir():
        if not re.fullmatch(identity + r'-[a-f0-9]{16}\.json', path.name):
            continue
        status = read_json_root(path, 0o640, GID, 4096)
        require(status.get('manifestSha256') == identity
                and type(status.get('updatedAt')) is str
                and len(status['updatedAt']) <= 64
                and receipt_archive_name(status) == path.name,
                'SSD retained receipt filename or identity differs')
        if (status.get('status'), status.get('phase')) == ('INSTALLED', 'COMPLETE'):
            require(set(status) == {'format', 'manifestSha256', 'status', 'phase', 'updatedAt'}
                    and status['format'] == STATUS_FORMAT,
                    'invalid SSD archived success receipt')
            found.append(path)
    require(len(found) == 1, 'unique SSD archived success receipt required')


def ssd_retention_file_seals(root, tree):
    """Detect same-inode edits before cleanup, including after a crash."""
    seals = {}
    for name, identity in tree.items():
        if identity[2] == 'file':
            info = (root / name).lstat()
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                    and [info.st_dev, info.st_ino, 'file'] == identity,
                    'SSD retained file identity changed')
            seals[name] = [info.st_size, info.st_mtime_ns, info.st_ctime_ns]
    return seals


def verify_retired_ssd_kit(config, deps, public_der, signed_candidate, *, verify_bytes):
    """Historical receipt/bytes proof, never a live restore or startup admission.

    The candidate is the active signed deployment or the independently signed
    previous deployment inside its successor's exact kit. The original host
    checkpoint intent is gone; authenticate its bound canonical bytes without
    recreating it. Historical physical profiles are evidence, not live paths.
    """
    candidate, candidate_payload = signed_candidate
    identity = candidate['manifest_sha256']
    entry, journal_raw = read_ssd_retired_entry(identity)
    verify_ssd_archived_success(identity)
    roots = ssd_retention_roots(config, identity)
    directory, stage = roots['checkpoint'], roots['deployment']
    for root in roots.values():
        verify_deployment_parents(root)
        verify_deployment_directory(root.parent, evidence=True)
        verify_deployment_directory(root, evidence=True)
        require(root.resolve(strict=True) == root, 'noncanonical SSD retention path')
    trees = {role: retention_tree(root) for role, root in roots.items()}
    seals = {role: ssd_retention_file_seals(root, trees[role]) for role, root in roots.items()}
    names = rollback_names(entry['backup_id'])
    require({p.name for p in directory.iterdir()} == set(names.values()) | {'capture.json', *SSD_CHECKPOINT_FILES}
            and {p.name for p in stage.iterdir()} == {'previous', 'runtime.env', ROLLBACK_RUNTIME},
            'SSD retention artifact inventory differs')
    digest = lambda raw: hashlib.sha256(raw).hexdigest()
    original = read_upload_config_bytes(stage / ROLLBACK_RUNTIME, 0o600, 65536)
    desired = read_upload_config_bytes(stage / 'runtime.env', 0o600, 65536)
    require(digest(original) == entry['runtime_sha256'] and digest(desired) == entry['candidate_runtime_sha256'],
            'SSD retained runtime differs from retired journal')
    previous_config = dict(config, compose_project_dir=str(stage / 'previous'),
                           runtime_env=str(stage / ROLLBACK_RUNTIME))
    previous, payload = verify_local_deployment(previous_config, deps, public_der)
    require(previous['manifest_sha256'] == entry['previous'], 'SSD retained previous signature differs')
    assert_runtime_identity(previous_config, previous)
    assert_runtime_identity(dict(config, runtime_env=str(stage / 'runtime.env')), candidate)
    proof_path = directory / SSD_ROLLBACK_PROOF
    proof_raw = read_upload_config_bytes(proof_path, 0o600, 16384)
    proof = json.loads(proof_raw, object_pairs_hook=unique_upload_json)
    require(type(proof) is dict and proof_raw == (canonical(proof) + '\n').encode()
            and digest(proof_raw) == entry['ssd_rollback_sha256'], 'SSD retained proof hash mismatch')
    external_sha256 = proof.get(EXTERNAL_AUTHORITY_KEY)
    require(external_sha256 is None or type(external_sha256) is str and HASH.fullmatch(external_sha256),
            'invalid historical external authority')
    helper = load_signed_module(previous_config, previous, 'update-backup.py')
    require(all(callable(helper.get(key)) for key in ('read_ssd_record', 'ssd_capture_intent', 'parse_capture'))
            and helper.get('SSD_INTENT_FILE') == SSD_CHECKPOINT_FILES[0]
            and helper.get('SSD_RECEIPT_FILE') == SSD_CHECKPOINT_FILES[1],
            'retained signed helper lacks SSD checkpoint contract')
    if external_sha256 is not None:
        require_external_checkpoint_helper(helper)
    environment = {'HOMECLOUD_RECOVERY_MANIFEST_SHA256': entry['previous'],
                   'HOMECLOUD_RECOVERY_RUNTIME_SHA256': entry['runtime_sha256']}
    if external_sha256 is not None:
        environment[EXTERNAL_AUTHORITY_HANDOFF] = external_sha256
    capture_raw = read_upload_config_bytes(directory / 'capture.json', 0o600, 4096)
    capture = helper['parse_capture'](capture_raw, environment)
    intent, intent_sha = helper['read_ssd_record'](directory, SSD_CHECKPOINT_FILES[0])
    receipt, receipt_sha = helper['read_ssd_record'](directory, SSD_CHECKPOINT_FILES[1])
    evidence = intent['evidence']
    require(intent == helper['ssd_capture_intent'](directory, environment, evidence)
            and capture['operation_id'] == intent['operation_id'] == entry['ssd_operation_id']
            and intent['capture_sha256'] == digest(capture_raw), 'historical SSD capture intent differs')
    metadata_sha = verify_rollback_metadata(directory, entry['previous'], entry['backup_id'],
                                            verify_bytes=verify_bytes, runtime=original)
    metadata = json.loads(read_upload_config_bytes(directory / names['meta'], 0o600, 16384),
                          object_pairs_hook=unique_upload_json)
    require(metadata['format_version'] == '2' and metadata['share_policy']['version'] == 1
            and receipt == {'format': helper['SSD_RECEIPT_FORMAT'], 'operation_id': entry['ssd_operation_id'],
                            'intent_sha256': intent_sha, 'backup_id': entry['backup_id'],
                            'metadata_sha256': metadata_sha}
            and receipt_sha == entry['ssd_checkpoint_sha256'], 'historical SSD receipt differs')
    contract = evidence['upload_contract']
    physical = evidence['upload_physical']
    require(type(proof.get('startup_gate_sha256')) is str and HASH.fullmatch(proof['startup_gate_sha256']),
            'invalid historical SSD startup gate hash')
    bound_intent = {'candidate': identity, 'previous': entry['previous'], 'upload_contract': contract}
    expected_proof = {
        'format': 'homecloud-ssd-rollback-v1',
        **{key: value for key, value in entry.items() if key not in ('format', 'step', 'ssd_rollback_sha256')},
        'capture_sha256': digest(capture_raw), 'intent_sha256': intent_sha,
        'checkpoint_intent_sha256': digest(canonical(bound_intent).encode()),
        'metadata_sha256': metadata_sha, 'upload_contract': contract,
        'startup_gate_sha256': proof['startup_gate_sha256'],
        'upload_device': {key: physical[key] for key in ('uuid', 'mount_source', 'filesystem_type')},
        'upload_physical': physical, 'workspace_inventory_sha256': evidence['workspace_inventory_sha256'],
        'pending_guard_sha256': evidence['pending_guard_sha256'],
    }
    if external_sha256 is not None:
        expected_proof[EXTERNAL_AUTHORITY_KEY] = external_sha256
    require(proof == expected_proof, 'historical SSD rollback proof differs from capture')
    terminal_path = ssd_terminal_receipt_path(entry)
    verify_deployment_parents(terminal_path)
    terminal_raw = read_upload_config_bytes(terminal_path, 0o600, 16384)
    terminal = json.loads(terminal_raw, object_pairs_hook=unique_upload_json)
    require(type(terminal) is dict and set(terminal) == {
                'format', 'entry', 'project', 'services', 'marker', 'upload_contract',
                'candidate_payload_sha256', 'proof_sha256'}
            and terminal_raw == (canonical(terminal) + '\n').encode()
            and terminal['format'] == 'homecloud-ssd-terminal-v1' and terminal['entry'] == entry
            and terminal['candidate_payload_sha256'] == digest(candidate_payload)
            and terminal['proof_sha256'] == digest(canonical(proof).encode())
            and terminal['upload_contract'] == contract and terminal['marker'] == capture['marker_identity']
            and terminal['project'] == parse_runtime_values(desired).get('COMPOSE_PROJECT_NAME'),
            'historical SSD terminal receipt differs')
    services = terminal['services']
    require(type(services) is dict and set(services) in (
                {'db', 'backend', 'frontend', 'ingress'},
                {'db', 'backend', 'frontend', 'ingress', 'preview-worker'}),
            'invalid SSD retained service inventory')
    for service in services.values():
        require(type(service) is dict and set(service) == {'container_id', 'image_id', 'config_hash'}
                and type(service['container_id']) is str and HASH.fullmatch(service['container_id'])
                and type(service['config_hash']) is str and HASH.fullmatch(service['config_hash'])
                and type(service['image_id']) is str and DIGEST.fullmatch(service['image_id']),
                'invalid SSD retained service identity')
    db_path = ssd_forward_db_binding_path(entry)
    raw_db = read_upload_config_bytes(db_path, 0o600, 4096)
    disk = json.loads(raw_db, object_pairs_hook=unique_upload_json)['disk']
    require(type(disk) is list and len(disk) == 4 and helper['valid_marker'](disk[:2])
            and disk[2:] == capture['service_identities']['db']
            and raw_db == ssd_forward_db_binding_bytes(entry, terminal['project'], disk, services['db']),
            'historical SSD database binding differs')
    for role, service in services.items():
        if role != 'db':
            require(read_upload_config_bytes(ssd_forward_role_path(entry, role), 0o600, 4096)
                    == ssd_forward_role_bytes(entry, role, terminal['project'], service),
                    'historical SSD service binding differs')
    require(read_upload_config_bytes(terminal_path, 0o600, 16384) == terminal_raw
            and read_ssd_retired_entry(identity) == (entry, journal_raw)
            and read_upload_config_bytes(proof_path, 0o600, 16384) == proof_raw
            and {role: retention_tree(root) for role, root in roots.items()} == trees
            and {role: ssd_retention_file_seals(root, trees[role]) for role, root in roots.items()} == seals,
            'SSD retention authority changed during verification')
    return {'entry': entry, 'trees': trees, 'seals': seals}, (previous, payload), proof


def verify_ssd_retention_idle(descriptors):
    verify_ssd_rollback_locks(descriptors)
    require(not journal_exists() and not any(os.path.lexists(path) for path in (
        checkpoint_intent(), BASE_DIR / 'status/current.json', BASE_DIR / 'status/archiving.json',
        BASE_DIR / 'inbox/request.json')),
        'active or unretired update prevents SSD retention')
    assert_no_foreign_operation()


def verify_ssd_retention_current(config, deps, public_der, signed_candidate, kit, proof, upload):
    lock, payload = signed_candidate
    require(read_installed_lock() == signed_candidate
            and verify_local_deployment(config, deps, public_der) == signed_candidate,
            'SSD retention current signed installation changed')
    project, runtime_hash = verify_recovery_runtime(config, public_der, signed_updates=True)
    startup = read_ssd_startup_binding(config, lock)
    require(runtime_hash == kit['entry']['candidate_runtime_sha256']
            and require_qualified_ssd_update_source(config, deps, lock, lock, project) == upload
            and all(startup[key] == proof[key] for key in ('upload_contract', 'startup_gate_sha256', 'upload_device'))
            and proof['upload_contract'] == upload
            and external_authority_sha256(qualified_external_compose(config, lock)) == proof.get(EXTERNAL_AUTHORITY_KEY),
            'SSD retention current rollback authority changed')
    smoke_https(config, deps)


def read_ssd_retention_registry():
    path = ssd_retention_path()
    if not os.path.lexists(path):
        return None
    verify_deployment_parents(path)
    raw = read_upload_config_bytes(path, 0o600, MAX_BODY)
    registry = json.loads(raw, object_pairs_hook=unique_upload_json)
    require(type(registry) is dict and set(registry) == {'format', 'protected', 'obsolete'}
            and registry['format'] == SSD_RETENTION_FORMAT and type(registry['obsolete']) is list
            and 0 < len(registry['obsolete']) <= SSD_RETENTION_LIMIT
            and raw == canonical(registry).encode(), 'invalid SSD retention registry')
    kits = [*registry['obsolete'], registry['protected']]
    for kit in kits:
        require(type(kit) is dict and set(kit) == {'entry', 'trees', 'seals'}, 'invalid SSD registered kit')
        entry = kit['entry']
        ssd_rollback_entry_keys(entry, published=True, recovery=True, dispatch_only=True)
        rollback_names(entry['backup_id'])
        require(entry['step'] == 'COMPLETE' and type(kit['trees']) is dict
                and set(kit['trees']) == {'checkpoint', 'deployment'}
                and type(kit['seals']) is dict and set(kit['seals']) == set(kit['trees']),
                'invalid SSD registered inventory')
        for role, tree in kit['trees'].items():
            require(type(tree) is dict and '.' in tree and tree['.'][2] == 'directory'
                    and all(type(name) is str and str(Path(name)) == name and not Path(name).is_absolute()
                            and '..' not in Path(name).parts and type(item) is list and len(item) == 3
                            and all(type(number) is int and number >= 0 for number in item[:2])
                            and item[2] in ('directory', 'file') for name, item in tree.items()),
                    'invalid SSD registered filesystem inventory')
            seals = kit['seals'][role]
            require(type(seals) is dict and set(seals) == {name for name, item in tree.items() if item[2] == 'file'}
                    and all(type(seal) is list and len(seal) == 3 and all(type(number) is int for number in seal)
                            for seal in seals.values()), 'invalid SSD registered file seals')
    entries = [kit['entry'] for kit in kits]
    require(len({entry['candidate'] for entry in entries}) == len(entries)
            and all(newer['previous'] == older['candidate'] for older, newer in zip(entries, entries[1:])),
            'SSD retention registry is not an exact generation chain')
    return registry


def precheck_ssd_registered_tree(root, expected, seals):
    """Before deleting either half, validate both original/quarantined states."""
    quarantine = root.with_name('.prune-' + root.name)
    verify_deployment_parents(root)
    verify_deployment_directory(root.parent, evidence=True)
    require(not root.is_symlink() and not quarantine.is_symlink(), 'unsafe SSD retained cleanup path')
    if os.path.lexists(root):
        require(not os.path.lexists(quarantine) and retention_tree(root) == expected
                and ssd_retention_file_seals(root, expected) == seals,
                'SSD registered rollback tree changed')
    elif os.path.lexists(quarantine):
        remaining = retention_tree(quarantine)
        require(remaining.get('.') == expected.get('.')
                and all(expected.get(name) == item for name, item in remaining.items())
                and all(seals.get(name) == seal for name, seal in ssd_retention_file_seals(quarantine, remaining).items()),
                'SSD quarantined tree has unregistered objects')


def cleanup_ssd_retention(config, deps, public_der, descriptors, signed_candidate, upload):
    """Only a successful signed SSD archive pass may rotate verified updater kits."""
    verify_ssd_retention_idle(descriptors)
    identity = signed_candidate[0]['manifest_sha256']
    registry = read_ssd_retention_registry()
    if registry is None:
        if not ssd_retention_pair_present(config, identity):
            return
        entry, _ = read_ssd_retired_entry(identity)
        if not ssd_retention_pair_present(config, entry['previous']):
            return  # No eligible predecessor: never rehash the current archive on the timer.
    else:
        require(identity not in {kit['entry']['candidate'] for kit in registry['obsolete']},
                'SSD retention cannot prune a rolled-back installed generation')
    current, previous, proof = verify_retired_ssd_kit(config, deps, public_der, signed_candidate, verify_bytes=False)
    if registry is None:
        # Validate/record the whole reachable chain before any tree can disappear.
        obsolete = []
        seen = {identity}
        while ssd_retention_pair_present(config, previous[0]['manifest_sha256']):
            ancestor_id = previous[0]['manifest_sha256']
            require(ancestor_id not in seen and len(obsolete) < SSD_RETENTION_LIMIT,
                    'SSD retention chain is cyclic or exceeds its bound')
            try:
                kit, previous, _ = verify_retired_ssd_kit(config, deps, public_der, previous, verify_bytes=True)
            except Exception:
                # No authority to adopt a broken historical kit or anything beyond it.
                print('UPDATE_SSD_RETENTION_HISTORICAL_KIT_UNVERIFIED', file=sys.stderr)
                break
            seen.add(ancestor_id)
            obsolete.append(kit)
        if not obsolete:
            return
        registry = {'format': SSD_RETENTION_FORMAT, 'protected': current, 'obsolete': list(reversed(obsolete))}
        registered = False
    else:
        registered = True
        # A newer install can complete while cleanup is pending. Never accept a
        # rollback or unrelated generation as renewed permission to prune.
        target = registry['protected']
        cursor = current
        seen = {identity}
        while cursor['entry']['candidate'] != target['entry']['candidate']:
            ancestor_id = previous[0]['manifest_sha256']
            require(ancestor_id not in seen and len(seen) <= SSD_RETENTION_LIMIT,
                    'SSD pending retention is not an ancestor of installed generation')
            seen.add(ancestor_id)
            cursor, previous, _ = verify_retired_ssd_kit(config, deps, public_der, previous, verify_bytes=False)
        require(cursor == target, 'SSD protected registered rollback tree changed')
    # The latest rollback data must still be byte-complete and its live source
    # qualified; do not rehash when the predecessor/registry was absent.
    checked, _, checked_proof = verify_retired_ssd_kit(config, deps, public_der, signed_candidate, verify_bytes=True)
    require(checked == current and checked_proof == proof, 'last SSD rollback kit changed')
    verify_ssd_retention_current(config, deps, public_der, signed_candidate, current, proof, upload)
    verify_ssd_retention_idle(descriptors)
    if not registered:
        payload = canonical(registry).encode()
        require(len(payload) <= MAX_BODY, 'SSD retention inventory exceeds budget')
        write_private_file(ssd_retention_path(), payload, gid=ROOT_GID)
        require(read_ssd_retention_registry() == registry, 'SSD retention registry publication differs')
    for kit in registry['obsolete']:
        verify_ssd_retention_idle(descriptors)
        require(read_installed_lock() == signed_candidate, 'SSD retained installation changed')
        for role, root in ssd_retention_roots(config, identity).items():
            require(retention_tree(root) == current['trees'][role]
                    and ssd_retention_file_seals(root, current['trees'][role]) == current['seals'][role],
                    'protected SSD rollback kit changed before cleanup')
        roots = ssd_retention_roots(config, kit['entry']['candidate'])
        for role, root in roots.items():
            precheck_ssd_registered_tree(root, kit['trees'][role], kit['seals'][role])
        for role, root in roots.items():
            remove_registered_tree(root, kit['trees'][role])
    # The durable registry is removed only after both halves of all registered
    # obsolete trees are absent. The protected kit and all receipts stay intact.
    ssd_retention_path().unlink()
    fsync_dir(ssd_retention_path().parent)
    print('UPDATE_SSD_RETENTION_CLEANUP_COMPLETE')


def retry_ssd_retention_cleanup(config, deps, public_der, descriptors, signed_candidate, upload):
    try:
        cleanup_ssd_retention(config, deps, public_der, descriptors, signed_candidate, upload)
    except Exception:
        # Keep the healthy installation and any durable pending cleanup authority.
        # Do not expose private paths, runtime values or backup names in logs.
        print('UPDATE_SSD_RETENTION_CLEANUP_PENDING', file=sys.stderr)


def finish_completed_bundle(config, deps, public_der, entry):
    require(
        entry['step'] == 'COMPLETE',
        'incomplete bundle cannot commit retention',
    )

    verify_bound_runtime_receipt(config, entry)

    directory = checkpoint_directory(entry['candidate'])

    proof = directory / ROLLBACK_PROOF

    if not proof.exists():
        require(
            'candidate_runtime_sha256' not in entry,
            'required completed runtime proof missing',
        )
        require(not proof.is_symlink(), 'unsafe rollback proof')

        # Legacy transactions predate retention evidence.
        # Never guess ownership or delete their backups.
        clear_journal()
        return

    installed, _ = read_installed_lock()

    require(
        installed['manifest_sha256'] == entry['candidate'],
        'completed retention differs from installed bundle',
    )

    status = read_json_root(
        BASE_DIR / 'status' / 'current.json',
        0o640, GID, 4096,
    )

    bound = 'candidate_runtime_sha256' in entry

    allowed_status = {('INSTALLED', 'COMPLETE')}

    if bound:
        allowed_status.add(('RUNNING', 'VERIFY_HEALTH'))

    require(
        (status.get('status'), status.get('phase')) in allowed_status
        and status.get('manifestSha256') == entry['candidate'],
        'valid update receipt required for retention',
    )

    new_kit = verify_rollback_kit(
        config, deps, public_der, entry,
    )

    registry = read_retention_registry()

    if registry is not None and (
        registry['current']['candidate'] == entry['candidate']
    ):
        # Crash after registry publication but before journal clear.
        require(
            registry['current'] == new_kit,
            'published rollback kit changed',
        )

    else:
        require(
            registry is None or not registry['obsolete'],
            'previous retention cleanup incomplete',
        )

        write_retention_registry({
            'format': RETENTION_FORMAT,
            'current': new_kit,
            'obsolete': (
                [] if registry is None
                else [registry['current']]
            ),
        })

    # The rollback kit is durable before acknowledging a bound update.
    if bound:
        publish_status(
            entry['candidate'], 'INSTALLED', 'COMPLETE', deps,
        )

    # The new complete kit is durable before retiring the transaction.
    clear_journal()

    retry_retention_cleanup(
        config, deps, public_der,
    )



# Совместимый постоянный launcher подписанного S1.
BOUND_LAUNCHER_LEGACY_SHA256 = (
    '8614cceb30d38fb197a9f2e7bec24154755c7f6be5aabebf44951b17b52dd0f9'
)
BOUND_LAUNCHER_PROTOCOL = 'homecloud-bound-worker-v1'
SSD_LAUNCHER_PROTOCOL = 'homecloud-ssd-bound-worker-v2'



def repair_bound_runtime_launcher(deps, expected_manifest):
    """Explicit operator recovery from the active signed deployment."""
    require(
        os.geteuid() == 0 and sys.platform == 'linux',
        'launcher repair requires root Linux host',
    )
    require(
        type(expected_manifest) is str
        and HASH.fullmatch(expected_manifest),
        'expected installed manifest identity is required',
    )

    config = load_config()
    descriptors = acquire_operation_locks()

    try:
        assert_no_foreign_operation()

        pending = (
            journal_path(),
            checkpoint_intent(),
            BASE_DIR / 'inbox' / 'request.json',
            BASE_DIR / 'status' / 'current.json',
            BASE_DIR / 'status' / 'archiving.json',
        )

        for path in pending:
            try:
                path.lstat()
            except FileNotFoundError:
                continue
            raise Refusal('unfinished update requires reconciliation')

        key = load_public_key()
        installed, installed_bytes = read_installed_lock()
        deployment, deployment_bytes = verify_local_deployment(
            config, deps, key,
        )

        require(
            installed['manifest_sha256'] == expected_manifest
            and deployment['manifest_sha256'] == expected_manifest
            and installed_bytes == deployment_bytes,
            'installed and signed deployment identities differ',
        )

        check_deployment_compatibility(deployment, installed)

        require(
            all(name in deployment['source_files']
                for name in UPGRADE_PATHS),
            'launcher repair requires a bound signed deployment',
        )

        project, _ = verify_recovery_runtime(
            config, key, signed_updates=True,
        )
        verify_recovery_services(
            config, deps, installed, project,
        )

        relative = 'deploy/user/update-worker.py'
        active = Path(config['compose_project_dir']) / relative
        payload = read_deployment_file(active, 0o644)

        digest = hashlib.sha256(payload).hexdigest()

        require(
            digest == deployment['source_files'].get(relative),
            'signed worker source changed',
        )

        verify_deployment_parents(WORKER_PATH.parent)
        verify_deployment_directory(WORKER_PATH.parent)

        try:
            WORKER_PATH.lstat()
        except FileNotFoundError:
            previous = None
        else:
            previous = read_deployment_file(WORKER_PATH, 0o700)
            require(
                WORKER_PATH.lstat().st_gid == ROOT_GID,
                'unsafe launcher group',
            )

        if previous != payload:
            write_private_file(
                WORKER_PATH, payload, 0o700, ROOT_GID,
            )

        require(
            read_deployment_file(WORKER_PATH, 0o700) == payload
            and WORKER_PATH.lstat().st_gid == ROOT_GID,
            'launcher repair verification failed',
        )

        fsync_dir(WORKER_PATH.parent)

        print('LAUNCHER_REPAIR_PASS ' + expected_manifest + ' ' + digest)

    finally:
        release_operation_locks(descriptors)



def require_bound_runtime_launcher(config, deployment):
    relative = 'deploy/user/update-worker.py'
    active = Path(config['compose_project_dir']) / relative

    require(
        Path(__file__) == active,
        'runtime binding requires the active signed worker',
    )

    payload = read_deployment_file(active, 0o644)

    require(
        hashlib.sha256(payload).hexdigest()
        == deployment['source_files'].get(relative),
        'signed worker source changed',
    )

    verify_deployment_parents(WORKER_PATH.parent)
    verify_deployment_directory(WORKER_PATH.parent)

    current = read_deployment_file(WORKER_PATH, 0o700)

    require(
        hashlib.sha256(current).hexdigest()
        == BOUND_LAUNCHER_LEGACY_SHA256
        or globals().get('__homecloud_launcher_protocol__')
        == BOUND_LAUNCHER_PROTOCOL,
        'incompatible permanent launcher requires operator migration',
    )



@contextmanager
def ssd_checkpoint_transaction_window(config, deps, public_der, deployment, installed,
                                      descriptors, identity, upload):
    """Run the signed original recovery modules under both host locks.

    No ambient recovery module is accepted. The worker is synchronous; its
    temporary recovery environment and private module names are restored on
    every exit. The permanent HDD flock encloses the existing SSD fence.
    """
    import builtins
    import types

    verify_ssd_rollback_locks(descriptors)
    verified, payload = verify_local_deployment(config, deps, public_der)
    require(verified == deployment == installed
            and read_installed_lock() == (verified, payload),
            'SSD transaction installed authority changed')
    require(read_upload_lifecycle_contract(config, deployment) == upload,
            'SSD transaction upload authority changed')
    project, fingerprint = verify_recovery_runtime(config, public_der, signed_updates=True)
    directory = BASE_DIR / 'checkpoints' / identity
    verify_deployment_directory(directory, evidence=True)

    root = Path(config['compose_project_dir'])
    paths = {
        'recovery_config': 'scripts/recovery_config.py',
        'recovery_storage': 'scripts/recovery_storage.py',
        # The NFS reference fence lazily imports the mountinfo decoder and
        # local external mount identity helper. restore_storage itself imports
        # recovery_storage; load it only after that signed module is executed.
        'restore_storage': 'scripts/restore_storage.py',
        'update_backup': 'deploy/user/update-backup.py',
    }
    modules = {}
    code = {}
    for name, relative in paths.items():
        path = root / relative
        verify_deployment_parents(path)
        raw = read_upload_config_bytes(path, 0o644, 2 * 1024 * 1024)
        require(hashlib.sha256(raw).hexdigest() == deployment['source_files'].get(relative),
                'SSD transaction recovery source is not signed')
        module = types.ModuleType('_homecloud_ssd_transaction_' + name)
        module.__file__ = str(path)
        require(module.__name__ not in sys.modules, 'SSD transaction module already active')
        modules[name] = module
        code[name] = compile(raw, str(path), 'exec')

    def signed_import(name, globals=None, locals=None, fromlist=(), level=0):
        if level == 0 and name in ('recovery_config', 'recovery_storage', 'restore_storage'):
            return modules[name]
        return builtins.__import__(name, globals, locals, fromlist, level)

    with recovery_handoff_descriptors(descriptors) as inherited:
        environment = recovery_child_environment(config, {
            'project': project, 'manifest_sha256': installed['manifest_sha256'],
        }, fingerprint, inherited)
        environment.update({
            'HOMECLOUD_UPDATE_CHECKPOINT_DIR': str(directory),
            'BACKUP_DIR': str(directory),
            'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT': canonical(upload),
        })
        external=qualified_external_compose(config,deployment) if _nfs_profile_present(CONFIG_PATH.parent/EXTERNAL_NFS_APPEND_PROFILE_NAME) else None
        if external_binding_has_append(external):environment[_APPEND_HANDOFF]=canonical(append_checkpoint_generation_record(identity,external))
        previous_environment = os.environ.copy()
        try:
            os.environ.clear()
            os.environ.update(environment)
            for module in modules.values():
                sys.modules[module.__name__] = module
            for name in paths:
                module = modules[name]
                module.__dict__['__builtins__'] = dict(vars(builtins), __import__=signed_import)
                exec(code[name], module.__dict__)
            recovery = modules['recovery_config']
            storage = modules['recovery_storage']
            helper = modules['update_backup']
            require(helper.SSD_CHECKPOINT_TRANSACTION == 'fenced-sql-and-journal-v1',
                    'signed SSD transaction capability changed')
            os.environ.update(recovery.load_config())
            snapshot = storage.resolve_storage()
            capture = helper.parse_capture(
                helper.read_small(directory / helper.CAPTURE_FILE, 4096), environment)
            require(storage.verify_user_recovery_locks(environment) == inherited,
                    'SSD transaction recovery lock handoff changed')
            fd = os.open(snapshot['source'], os.O_RDONLY | os.O_DIRECTORY
                         | os.O_NOFOLLOW | os.O_CLOEXEC)
            try:
                storage.backup_fence(snapshot, fd, acquire=True)

                def root_fence():
                    verify_ssd_rollback_locks(descriptors)
                    storage.backup_fence(snapshot, fd, acquire=False)

                yield helper, storage, snapshot, inherited[0], capture, environment, directory, root_fence
            finally:
                os.close(fd)
        finally:
            for module in modules.values():
                if sys.modules.get(module.__name__) is module:
                    del sys.modules[module.__name__]
            os.environ.clear()
            os.environ.update(previous_environment)


def complete_ssd_checkpoint_transaction(config, deps, descriptors, installed, deployment, key,
                                        candidate, staged, refs, upload, backup, plan,
                                        validate_db, check_history):
    """Publish a durable DEPLOY journal only after fenced SQL restore validation."""
    identity = candidate['manifest_sha256']
    previous = installed['manifest_sha256']
    validated = None
    original = read_deployment_file(env_path(config), 0o600)
    desired = read_deployment_file(env_path(staged), 0o600)
    original_hash = hashlib.sha256(original).hexdigest()
    desired_hash = hashlib.sha256(desired).hexdigest()
    expected_intent = {'candidate': identity, 'previous': previous, 'upload_contract': upload}

    with ssd_checkpoint_transaction_window(
        config, deps, key, deployment, installed, descriptors, identity, upload,
    ) as (helper, storage, snapshot, operation_fd, capture, environment, directory, root_fence):
        receipt, receipt_sha = helper.read_ssd_record(directory, helper.SSD_RECEIPT_FILE)
        require(receipt == backup and capture['operation_id'] == backup['operation_id'],
                'SSD transaction capture receipt changed')

        def validate(admission):
            nonlocal validated
            require(admission['operation_id'] == backup['operation_id']
                    and admission['backup_id'] == backup['backup_id']
                    and admission['metadata_sha256'] == backup['metadata_sha256']
                    and admission['receipt_sha256'] == receipt_sha
                    and admission['manifest_sha256'] == previous
                    and admission['runtime_sha256'] == original_hash
                    and admission['upload_contract'] == upload,
                    'SSD transaction restore admission differs from capture')
            root_fence()
            require(read_checkpoint_intent()[0] == expected_intent and not journal_exists(),
                    'SSD transaction intent changed before SQL validation')
            qualify_public_share_links(config, deps, staged, refs, upload_receipt=upload,
                                       candidate_lock=candidate)
            database_bytes = database_size(config, deps, upload_receipt=upload)
            dump = directory / ('homecloud_db_' + backup['backup_id'] + '.sql.gz')
            with timed_update_stage('RESTORE_PROBE'):
                validate_db(docker_prefix(config), refs['db'], dump,
                            lambda rows: check_history(installed, rows),
                            database_bytes=database_bytes, restore_timeout=plan['restore_seconds'])
            root_fence()
            validated = dict(admission)

        def commit(admission, confirm):
            require(validated is not None and admission == validated,
                    'SSD journal requires completed isolated SQL validation')
            root_fence()
            evidence = confirm()
            require(evidence['upload_contract'] == upload
                    and evidence['upload_physical'] == admission['upload_physical'],
                    'SSD journal live fence differs from restore admission')
            require(read_checkpoint_intent()[0] == expected_intent and not journal_exists(),
                    'SSD transaction intent changed before rollback publication')
            proposed = record_ssd_rollback_binding(config, deps, key, {
                'format': 'homecloud-update-bundle-v1',
                'candidate': identity, 'previous': previous, 'step': 'DEPLOY',
                'backup_id': backup['backup_id'],
                'runtime_sha256': original_hash,
                'candidate_runtime_sha256': desired_hash,
                'ssd_operation_id': backup['operation_id'],
                'ssd_checkpoint_sha256': receipt_sha,
            }, descriptors)
            # Proof publication is not itself a live fence. Revalidate both
            # flocks and the exact durable intent before the journal write.
            root_fence()
            require(confirm() == evidence, 'SSD journal live fence changed')
            require(read_checkpoint_intent()[0] == expected_intent and not journal_exists(),
                    'SSD transaction intent changed before durable journal')
            advance_bundle(proposed, 'DEPLOY')
            require(read_bundle_journal(ssd_recovery=True) == proposed,
                    'SSD durable journal differs from publication')
            verify_ssd_rollback_locks(descriptors)

        helper.qualify_ssd_checkpoint_restore(
            storage, snapshot, operation_fd, capture['marker_identity'],
            environment, directory, operation_id=backup['operation_id'],
            validate=validate, commit=commit)
        require(validated is not None and journal_exists(),
                'SSD transaction journal publication missing')


SSD_DRAIN_HANDOFF_PROTOCOL = 'ssd-drain-private-fd-v1'
SSD_APPEND_CHECKPOINT_DRAIN_TIMEOUT = 120
SSD_UPDATE_ADMISSION_LOCK_KEY = 1792832600  # backend/src/uploads/ssd-update-admission.ts


class SSDDrainPostgresSession:
    """Bounded, single-connection psql protocol for the drain window.

    The caller must pass the verified installed DB's exact Docker exec argv
    ending in psql -X -Atqw -v ON_ERROR_STOP=1 and a sanitized environment.
    All SQL here is constant, read-only apart from advisory locks/settings.
    """

    def __init__(self, argv, env, deadline, *, external=False, append=False, management=False, management_restore=False):
        self.external = external
        self.append = append
        self.management = management
        self.management_restore = management_restore
        require(time.monotonic() < deadline, 'SSD drain connection deadline expired')
        self.process = subprocess.Popen(
            argv, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, bufsize=0,
        )
        self.acquired = False
        try:
            self._write(b"SET statement_timeout = '2s';\n")
        except Exception:
            self.close()
            raise

    def _write(self, command):
        require(self.process.poll() is None and not self.process.stdin.closed,
                'SSD drain database connection lost')
        try:
            written = self.process.stdin.write(command)
        except OSError as error:
            raise Refusal('SSD drain database connection lost') from error
        require(written == len(command), 'incomplete SSD drain database command')

    def _query(self, sql, deadline):
        until = min(deadline, time.monotonic() + 4)
        require(time.monotonic() < until, 'SSD drain query deadline expired')
        command = (sql + ";\n").encode('ascii')
        require(len(command) <= 1024, 'invalid SSD drain SQL length')
        self._write(command)
        raw = b''
        with selectors.DefaultSelector() as selector:
            selector.register(self.process.stdout, selectors.EVENT_READ)
            while b'\n' not in raw:
                left = until - time.monotonic()
                require(left > 0 and selector.select(left), 'SSD drain database query timed out')
                chunk = os.read(self.process.stdout.fileno(), 128)
                require(chunk, 'SSD drain database connection lost')
                raw += chunk
                require(len(raw) <= 32, 'invalid SSD drain database response')
        require(raw.count(b'\n') == 1 and raw.endswith(b'\n')
                and self.process.poll() is None, 'invalid SSD drain database response')
        return raw[:-1]

    def try_acquire(self, deadline):
        require(not self.acquired, 'SSD drain lock already acquired')
        value = self._query(f'SELECT pg_try_advisory_lock({SSD_UPDATE_ADMISSION_LOCK_KEY}::bigint)', deadline)
        require(value in (b't', b'f'), 'invalid SSD drain lock response')
        self.acquired = value == b't'
        return self.acquired

    def confirm(self, deadline):
        require(self.acquired, 'SSD drain lock not acquired')
        value = self._query(
            "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_locks "
            "WHERE locktype='advisory' AND pid=pg_backend_pid() "
            f"AND classid=0 AND objid={SSD_UPDATE_ADMISSION_LOCK_KEY} "
            "AND objsubid=1 AND mode='ExclusiveLock' AND granted)", deadline)
        require(value == b't', 'SSD drain database lock lost')

    def writer_state(self, deadline):
        require(self.acquired, 'SSD drain lock not acquired')
        # Broad pre-check only. During checkpoint, the signed recovery guard
        # validates terminal receipts and exact filesystem state under its fence.
        value = self._query(
            "SELECT CASE WHEN "
            "EXISTS (SELECT 1 FROM public.upload_sessions WHERE status IN ('pending','uploading')) OR "
            "EXISTS (SELECT 1 FROM public.ssd_finalization_operations WHERE state IS NULL "
            "OR state NOT IN ('committed','cancelled') OR \"cleanupState\" IS DISTINCT FROM 'cleaned') OR "
            "EXISTS (SELECT 1 FROM public.file_copy_operations WHERE state IS NULL "
            "OR state NOT IN ('committed','released'))"
            + (" OR EXISTS (SELECT 1 FROM public.external_library_uploads "
               "WHERE state IN ('capturing','prepared','uncertain'))"
               if getattr(self, 'external', False) else "")
            + (" OR EXISTS (SELECT 1 FROM public.nfs_append_operations WHERE phase IS NULL OR phase NOT IN ('done','cancelled'))" if getattr(self,'append',False) else "")
            + (" OR EXISTS (SELECT 1 FROM public.external_library_management_operations WHERE phase IS NULL OR phase NOT IN ('reconciled','rejected')) OR EXISTS (SELECT 1 FROM public.external_libraries WHERE management_pending IS NOT NULL)"
               if getattr(self,'management',False) else "")
            + (" OR EXISTS (SELECT 1 FROM public.external_library_management_operations) OR EXISTS (SELECT 1 FROM public.external_library_management_refusals) OR EXISTS (SELECT 1 FROM public.external_libraries WHERE management_enabled)"
               if getattr(self,'management_restore',False) else "")
            + " THEN 'busy' ELSE 'idle' END", deadline)
        require(value in (b'busy', b'idle'), 'invalid SSD drain writer state')
        return value.decode('ascii')

    def close(self):
        try:
            self.process.stdin.close()
            try:
                self.process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                self.process.terminate()
                try:
                    self.process.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(timeout=1)
        finally:
            self.process.stdout.close()


def bind_ssd_drain_session(config, deps, installed, project, upload, *, site_edge=False, management_restore=False):
    """Provide one exact installed PostgreSQL target, not update admission.

    Site-edge enrollment explicitly reuses the same shared upload admission lock
    on current qualified OFF/ON runtimes; existing SSD-only callers stay ON.
    """
    require(type(site_edge) is bool and type(upload) is dict and
            (upload.get('mode') == 'on' or (site_edge and upload.get('mode') == 'off')),
            'SSD drain requires the qualified ON runtime')

    def inspect_runtime():
        return qualify_upload_runtime(
            config, deps, installed, project, roles=('db', 'backend'),
            expected_receipt=upload)

    baseline = inspect_runtime()
    require(baseline['manifest_sha256'] == installed['manifest_sha256']
            and baseline['project'] == project and baseline['upload'] == upload
            and set(baseline['containers']) == {'db', 'backend'},
            'SSD drain runtime authority mismatch')
    ids = tuple(baseline['containers'][role]['container_id']
                for role in ('db', 'backend'))
    require(all(type(value) is str and HASH.fullmatch(value) for value in ids)
            and ids[0] != ids[1], 'invalid SSD drain container identity')

    def confirm_runtime():
        require(inspect_runtime() == baseline,
                'SSD drain runtime authority changed')

    argv = docker_prefix(config) + [
        'exec', '-i', ids[0], '/bin/sh', '-ec',
        'test -n "$POSTGRES_USER"; '
        'case "$POSTGRES_DB" in ""|*=*|*/*) exit 1;; esac; '
        'exec env -i PATH=/usr/local/bin:/usr/bin:/bin PGCONNECT_TIMEOUT=3 '
        'psql -X -Atqw -v ON_ERROR_STOP=1 -h /var/run/postgresql '
        '-U "$POSTGRES_USER" -d "$POSTGRES_DB"',
    ]

    def open_session(deadline):
        confirm_runtime()
        external = qualified_external_compose(config, installed)
        options = {'external': True} if external is not None else {}
        if external_binding_has_append(external):options['append']=True
        if 'ExternalLibraryManagement1792834000000' in installed.get('schema_migrations', []):
            options['management']=True
            if management_restore: options['management_restore']=True
        return SSDDrainPostgresSession(argv, compose_env(config), deadline, **options)

    return open_session, confirm_runtime


class SSDUpdateDrainBusy(Refusal):
    """Retryable refusal before checkpoint creation or stopping writers."""


@contextmanager
def ssd_update_drain(open_session, confirm_runtime, *, timeout=60, interval=1,
                     monotonic=time.monotonic, sleep=time.sleep):
    """Keep new upload admission closed while existing work drains.

    The transport must use one dedicated database session and honor the passed
    absolute deadline for connection and each query. Its close releases the
    session-scoped exclusive lock, including on refusal or loss of authority.
    This is not a checkpoint admission; the caller must keep the same session
    through handoff to the established writer fence and recheck there.
    """
    require(type(timeout) is int and type(interval) is int
            and 0 < interval <= timeout <= 120, 'invalid SSD drain time bounds')
    deadline = monotonic() + timeout

    def remaining():
        seconds = deadline - monotonic()
        if seconds <= 0:
            raise SSDUpdateDrainBusy('SSD upload drain window expired; retry later')
        return seconds

    confirm_runtime()
    remaining()
    session = open_session(deadline)
    try:
        while True:
            remaining()
            acquired = session.try_acquire(deadline)
            remaining()
            require(type(acquired) is bool, 'invalid SSD update admission lock response')
            if acquired:
                break
            sleep(min(interval, remaining()))

        def state():
            remaining()
            confirm_runtime()
            remaining()
            session.confirm(deadline)
            remaining()
            result = session.writer_state(deadline)
            remaining()
            require(type(result) is str and result in ('busy', 'idle'),
                    'invalid SSD update writer state')
            return result

        while state() == 'busy':
            sleep(min(interval, remaining()))

        def confirm_handoff():
            if state() != 'idle':
                raise SSDUpdateDrainBusy('SSD work changed before handoff; retry later')

        yield confirm_handoff
    finally:
        session.close()



@contextmanager
def ordinary_ssd_writer_drain(open_session, confirm_runtime, verify_owned_phase, *,
                             action, generation, retire_append=None, restart_append=None):
    """Transfer the same PG admission lock to an independently owned writer fence.

    The native caller supplies exact local receipt/lock/physical observations
    for each phase. Neither a phase name nor this context grants permission
    to stop or mutate a service. Start draining only after archive work is done
    and the coordinator asks to create its own durable maintenance state.
    """
    require(action in ('backup','restore') and (generation is None if action == 'backup' else
            type(generation) is str and re.fullmatch(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}',generation))
            and all(callable(func) for func in (open_session,confirm_runtime,verify_owned_phase)),
            'invalid ordinary SSD writer drain authority')
    append=retire_append is not None or restart_append is not None
    require(not append or callable(retire_append) and callable(restart_append),'invalid append drain bridge')
    phases = ('before-intent','before-stop','writers-fenced') + (('before-restart',) if append else ())
    with ExitStack() as stack:
        index = 0
        active = True
        live_session = None
        confirm_idle = None
        stop_deadline = None

        def open_original(deadline):
            nonlocal live_session
            live_session = open_session(deadline)
            return live_session

        def handoff(phase):
            nonlocal index,confirm_idle,stop_deadline
            require(active and index < len(phases) and phase == phases[index],
                    'unexpected ordinary SSD drain phase')
            if phase == 'before-intent':
                verify_owned_phase('before-intent')
                confirm_idle = stack.enter_context(ssd_update_drain(open_original,confirm_runtime))
                confirm_idle()
                verify_owned_phase('before-intent')
            elif phase == 'before-stop':
                verify_owned_phase('owned-pre-stop')
                confirm_idle()
                stop_deadline = time.monotonic() + 120
                if append:retire_append(confirm_idle)
            elif phase=='before-restart':
                require(append and stop_deadline is not None,'missing append retired writer phase')
                verify_owned_phase('owned-before-restart')
                restart_append()
                verify_owned_phase('owned-before-restart')
            else:
                require(live_session is not None and stop_deadline is not None,
                        'ordinary SSD drain lease missing')
                verify_owned_phase('owned-stopped')
                # The backend is no longer live. Prove the same PostgreSQL
                # session and idle state without attempting the running app
                # checks used before the stop. This is bounded and not a
                # different lease or an update-checkpoint handoff.
                require(time.monotonic() < stop_deadline,
                        'ordinary SSD writer shutdown exceeded drain lease')
                live_session.confirm(stop_deadline)
                require(live_session.writer_state(stop_deadline) == 'idle',
                        'ordinary SSD writer state changed before transfer')
                verify_owned_phase('owned-stopped')
                stack.close()
            index += 1

        try:
            yield handoff
            require(index == len(phases),'ordinary SSD drain handoff incomplete')
        finally:
            active = False

def checkpoint_drain_options(external):
    # Only signed v3 checkpoints have the extra generation receipt and exact
    # writer retirement. Keep the existing default for other checkpoints and
    # for the independent ordinary backup/restore admission path.
    return ({'timeout': SSD_APPEND_CHECKPOINT_DRAIN_TIMEOUT}
            if external_binding_has_append(external) else {})



def capture_and_activate(config, deps, descriptors, installed, deployment, key, candidate, staged, refs, *, ssd_forward=False):
    require(
        not staged.get('share_policy_discovery_only'),
        'discovery-only share policy cannot be activated',
    )
    identity = candidate['manifest_sha256']
    previous = installed['manifest_sha256']
    require(not os.path.lexists(checkpoint_intent()) and not journal_exists(),
            'unfinished checkpoint or journal prevents capture')

    upload = read_upload_lifecycle_contract(config, deployment)
    ssd = upload['mode'] == 'on'
    require(type(ssd_forward) is bool and
            (not ssd_forward or ssd), 'SSD forward qualification requires an ON source')
    try:
        if ssd:
            verify_ssd_rollback_locks(descriptors)
            require(installed == deployment, 'SSD capture requires exact installed deployment')
            require(globals().get('__homecloud_ssd_launcher_protocol__') == SSD_LAUNCHER_PROTOCOL,
                    'SSD update requires compatible permanent launcher')
            helper = load_signed_module(config, deployment, 'update-backup.py')
            require(helper.get('SSD_CHECKPOINT_TRANSACTION') == 'fenced-sql-and-journal-v1',
                    'installed helper lacks fenced SSD transaction capability')
            require(helper.get('SSD_DRAIN_HANDOFF_PROTOCOL') == SSD_DRAIN_HANDOFF_PROTOCOL,
                    'installed helper lacks SSD drain checkpoint protocol')
            candidate_authority = dict(staged, runtime_env=config['runtime_env'])
            external = external_compose_pair(config, deployment, candidate_authority, candidate)
            require(external == staged.get('external_binding'),
                    'approved external library configuration changed before capture')
            require(external is None or ssd_forward,
                    'external libraries require the signed forward updater')
            if active_channel(config) == 'release':
                require(ssd_forward, 'RELEASE SSD requires the signed forward updater')
                require_ssd_release_baseline(config, deployment)
                require_ssd_release_baseline(candidate_authority, candidate)
            require(read_ssd_startup_binding(config, deployment)
                    == read_ssd_startup_binding(candidate_authority, candidate),
                    'SSD transaction generation authority differs')
        if staged.get('share_policy_source') is not None:
            require_bound_runtime_launcher(config, deployment)

        # Load the exact signed validation implementation before
        # maintenance. A missing resource contract cannot stop writers.
        validate_db = load_signed_module(
            staged, candidate, 'update-db-checkpoint.py',
        )['validate']

        require(
            'restore_timeout' in inspect.signature(
                validate_db
            ).parameters,
            'candidate lacks bounded restore contract',
        )

        check_history = load_signed_module(
            staged, candidate, 'update-compatibility.py',
        )['check_applied_migrations']

        if not ssd:
            cleanup_retention(config, deps, key)
            cleanup_failed_retention()

        options = {'upload_receipt': upload} if ssd else {}
        report_update_phase(identity, deps, 'PREPARE_RESOURCES')
        with timed_update_stage('PREPARE_RESOURCES'):
            plan = plan_update_resources(config, deps, identity, staged, **options)

    except Exception as error:
        reason = (
            error.code if isinstance(error, ResourceRefusal)
            else 'RESOURCE_CHECK_FAILED'
        )

        publish_status(
            identity, 'STOP', 'PREPARATION', deps, reason,
        )

        if isinstance(error, ResourceRefusal):
            print(str(error), file=sys.stderr)

        print('UPDATE_STOP ' + reason, file=sys.stderr)
        raise Refusal('update resource admission refused') from None

    if not ssd:
        publish_status(identity, 'RUNNING', 'BACKUP', deps)
        intent = {'candidate': identity, 'previous': previous}
        write_private_file(checkpoint_intent(), canonical(intent).encode(), gid=ROOT_GID)

    try:
        started = time.monotonic()

        if ssd:
            report_update_phase(identity, deps, 'DRAIN_UPLOADS')
            with ExitStack() as drain:
                with timed_update_stage('DRAIN_UPLOADS'):
                    project, _ = verify_recovery_runtime(config, key, signed_updates=True)
                    factory, confirm_runtime = bind_ssd_drain_session(
                        config, deps, installed, project, upload)
                    confirm_idle = drain.enter_context(ssd_update_drain(
                        factory, confirm_runtime, **checkpoint_drain_options(external)))
                phases = iter(('before-intent', 'before-stop', 'writers-fenced'))
                seen = []

                def handoff(phase):
                    require(phase == next(phases, None), 'unexpected SSD drain handoff phase')
                    if phase in ('before-intent', 'before-stop'):
                        confirm_idle()
                    verify_ssd_rollback_locks(descriptors)
                    if phase == 'before-intent':
                        publish_status(identity, 'RUNNING', 'BACKUP', deps)
                    if phase=='before-stop' and external_binding_has_append(external):
                        retire_qualified_append_generation(config,deps,installed,project,external,confirm_idle)
                    seen.append(phase)

                with timed_update_stage('BACKUP'):
                    backup = checkpoint_call(
                        config, key, deployment, installed,
                        descriptors, identity, 'capture', plan=plan,
                        allow_ssd_capture=True, drain_handoff=handoff, expected_external=external)
                require(seen == ['before-intent', 'before-stop', 'writers-fenced']
                        and os.path.lexists(checkpoint_intent()),
                        'SSD drain checkpoint handoff did not complete')

        else:
            with timed_update_stage('BACKUP'):
                backup = checkpoint_call(config, key, deployment, installed,
                                         descriptors, identity, 'capture', plan=plan)

        report_update_phase(identity, deps, 'VERIFY_BACKUP')
        if ssd:
            with timed_update_stage('VERIFY_BACKUP'):
                complete_ssd_checkpoint_transaction(
                    config, deps, descriptors, installed, deployment, key,
                    candidate, staged, refs, upload, backup, plan, validate_db, check_history)
            pending = read_bundle_journal(ssd_recovery=True)
            require(pending is not None and pending['candidate'] == identity,
                    'SSD cutover journal missing')
            if ssd_forward:
                # The caller pinned both signed generations. The
                # driver owns the durable DATABASE boundary and terminal commit.
                return execute_bound_ssd_forward_transaction(
                    config, deps, key, identity, descriptors)
            transition_ssd_pre_database_deployment(
                config, deps, key, pending, descriptors)
            # Candidate deployment is staged live, but DATABASE and writers
            # remain inhibited until the final operational startup admission.
            publish_status(identity, 'MANUAL_RECOVERY_REQUIRED',
                           'RECOVER', deps, 'RECOVERY_REQUIRED')
            return

        backup_ms = max(
            1, int((time.monotonic() - started) * 1000),
        )

        dump = checkpoint_directory(identity) / (
            'homecloud_db_' + backup['backup_id'] + '.sql.gz'
        )

        qualified_runtime = None
        original_runtime = None

        if staged.get('share_policy_source') is not None:
            original_runtime = read_deployment_file(
                env_path(config), 0o600,
            )
            qualified_runtime = read_deployment_file(
                env_path(staged), 0o600,
            )

        # Check existing public links while writers remain stopped.
        qualify_public_share_links(config, deps, staged, refs)

        # Re-measure after the writers have stopped.
        db_bytes = database_size(config, deps)

        started = time.monotonic()

        with timed_update_stage('RESTORE_PROBE'):
            validate_db(
                docker_prefix(config), refs['db'], dump,
                lambda rows: check_history(installed, rows),
                database_bytes=db_bytes,
                restore_timeout=plan['restore_seconds'],
            )

        restore_ms = max(
            1, int((time.monotonic() - started) * 1000),
        )

        record_verified_rollback(
            config, identity, previous, backup['backup_id'],
            candidate_runtime=qualified_runtime,
            expected_runtime=original_runtime,
        )

        measurement = {
            'backup_bytes': plan['backup_bytes'],
            'backup_ms': backup_ms,
            'database_bytes': db_bytes,
            'restore_ms': restore_ms,
        }

        # Timing history is advisory, never recovery authority.
        try:
            write_private_file(
                resource_history_path(),
                canonical(measurement).encode(),
            )
        except OSError:
            print(
                'UPDATE_RESOURCE_HISTORY_NOT_SAVED',
                file=sys.stderr,
            )

    except Exception as error:
        if ssd:
            if not os.path.lexists(checkpoint_intent()) and not journal_exists():
                reason = 'SSD_UPLOADS_BUSY' if isinstance(error, SSDUpdateDrainBusy) else 'SSD_DRAIN_UNAVAILABLE'
                publish_status(identity, 'STOP', 'PREPARATION', deps, reason)
                raise Refusal('SSD update did not start') from error
            publish_status(identity, 'MANUAL_RECOVERY_REQUIRED',
                           'RECOVER', deps, 'RECOVERY_REQUIRED')
            raise RecoveryRequired('SSD checkpoint transaction interrupted') from error
        recover_checkpoint(config, deps, descriptors)
        raise Refusal('update backup refused') from None

    journal = {
        'format': 'homecloud-update-bundle-v1',
        'candidate': identity,
        'previous': previous,
        'backup_id': backup['backup_id'],
    }

    if qualified_runtime is not None:
        journal['runtime_sha256'] = hashlib.sha256(
            original_runtime
        ).hexdigest()
        journal['candidate_runtime_sha256'] = hashlib.sha256(
            qualified_runtime
        ).hexdigest()

    advance_bundle(journal, 'DEPLOY')
    clear_checkpoint_intent()
    recover_bundle(config, deps)



def explicit_bridge_source(installed):
    present = [
        path in installed['source_files']
        for path in UPGRADE_PATHS
    ]

    if not any(present):
        return False

    require(
        all(present)
        and installed.get('tag') == 'v0.9.0-beta.11'
        and installed.get('commit')
        == '621f0b249c259fd599e90f92883fb33b8eaedddd',
        'explicit bridge requires the qualified beta.11 release',
    )

    return True


def migrate_legacy_bundle(deps, source):
    """One-time transition from a signed deployment that predates bundles."""
    require(os.geteuid() == 0 and sys.platform == 'linux', 'migration requires root Linux host')
    assert_upload_lifecycle_off()
    config = load_config()
    descriptors = acquire_operation_locks()
    try:
        assert_no_foreign_operation()
        require(not journal_exists() and not checkpoint_intent().exists()
                and not (BASE_DIR / 'inbox' / 'request.json').exists()
                and not (BASE_DIR / 'status' / 'current.json').exists()
                and not (BASE_DIR / 'status' / 'archiving.json').exists(),
                'another update is awaiting reconciliation')
        key = load_public_key()
        installed, _ = read_installed_lock()
        deployment, _ = verify_local_deployment(config, deps, key)
        bundled_bridge = explicit_bridge_source(installed)
        check_deployment_compatibility(deployment, installed)
        project, _ = verify_recovery_runtime(config, key)
        verify_recovery_services(config, deps, installed, project)

        supplied = dict(config, compose_project_dir=source)
        incoming, _ = verify_local_deployment(supplied, deps, key)
        identity = incoming['manifest_sha256']
        require(incoming['repository'] == REPOSITORY and version_key(incoming['tag']) > version_key(installed['tag'])
                and all(path in incoming['source_files'] for path in UPGRADE_PATHS),
                'bundle does not support this migration')
        path = update_work_dir(config) / identity
        path.mkdir(mode=0o700, exist_ok=True)
        verify_deployment_directory(path, evidence=True)
        if not (path / 'repo').exists():
            check_capacity([
                ('legacy-deployment-stage', path, 256 * MIB, 20000),
            ])
            with tempfile.TemporaryDirectory(prefix='.migration-', dir=path) as directory:
                target = Path(directory) / 'repo'
                shutil.copytree(source, target)
                verify_local_deployment(dict(config, compose_project_dir=str(target)), deps, key)
                for directory, _, names in os.walk(target, topdown=False):
                    for name in names:
                        with (Path(directory) / name).open('rb') as stream:
                            os.fsync(stream.fileno())
                    fsync_dir(directory)
                os.rename(target, path / 'repo')
                fsync_dir(path)

        candidate, _, _, staged, refs, appended = stage_release(config, deps, key, deployment, installed, {
            'tag': incoming['tag'], 'manifestSha256': identity,
        })
        if bundled_bridge:
            require(
                not appended and 'share_policy_source' not in staged,
                'explicit bridge must preserve schema and share policy',
            )

        compatibility = load_signed_module(staged, candidate, 'update-compatibility.py')
        check_applied_history(config, deps, compatibility, installed)
        cleanup_failed_retention()
        qualify_staged_images(config, deps, candidate, staged, refs)
        check_staged_postgres(config, deps, compatibility, refs)

        # The legacy unit can now resume the new journal after a host restart.
        # Its launcher remains installed while payload workers follow the bundle.
        worker = read_deployment_file(Path(staged['compose_project_dir']) / 'deploy/user/update-worker.py', 0o644)
        require(hashlib.sha256(worker).hexdigest() == candidate['source_files']['deploy/user/update-worker.py'],
                'migration launcher changed')
        if not bundled_bridge:
            verify_deployment_parents(WORKER_PATH.parent)
            write_private_file(WORKER_PATH, worker, 0o700)
        capture_and_activate(config, deps, descriptors, installed, deployment, key, candidate, staged, refs)
    finally:
        release_operation_locks(descriptors)


def signed_ssd_lifecycle_channel():
    """Route only; signed source eligibility is proved under operation locks."""
    if globals().get('__homecloud_ssd_launcher_protocol__') != SSD_LAUNCHER_PROTOCOL:
        return None
    config = load_config()
    channel = active_channel(config)
    _, inventory, _ = read_upload_lifecycle_inventory()
    return channel if 'upload' in inventory else None


def check_ssd_setup(config, channel):
    if channel is None:
        assert_upload_lifecycle_off()
        return False
    require(channel in ('test', 'release') and active_channel(config) == channel,
            'SSD setup channel does not match signed runtime')
    _, inventory, _ = read_upload_lifecycle_inventory()
    require('upload' in inventory, 'SSD setup requires SSD ON')
    return True


def refresh_release_candidate(deps, *, ssd_channel=None):
    config = load_config()
    ssd = check_ssd_setup(config, ssd_channel)
    descriptors = acquire_operation_locks()
    try:
        installed, _ = read_installed_lock()
        if not all(path in installed['source_files'] for path in UPGRADE_PATHS):
            return
        receipt = {
            'format': 'homecloud-release-candidate-v1', 'channel': active_channel(config),
            'installedManifestSha256': installed['manifest_sha256'],
            'expiresAt': int(deps.now().timestamp()) + 120,
            'status': 'check_unavailable', 'available': None,
        }
        try:
            assert_no_foreign_operation()
            require(not journal_exists(), 'unfinished bundle cutover')
            require(not checkpoint_intent().exists(), 'unfinished checkpoint capture')
            installed_receipt = BASE_DIR / 'status' / 'current.json'
            if installed_receipt.exists():
                status = read_json_root(installed_receipt, 0o640, GID, 4096)
                require(status.get('status') in ('INSTALLED', 'STOP'), 'update requires reconciliation')
            key = load_public_key()
            deployment, _ = verify_local_deployment(config, deps, key)
            check_deployment_compatibility(deployment, installed)
            project, _ = verify_recovery_runtime(config, key, signed_updates=True)
            compatibility = load_signed_module(config, deployment, 'update-compatibility.py')
            if ssd:
                upload = require_qualified_ssd_update_source(config, deps, installed, deployment, project)
                check_applied_history(config, deps, compatibility, installed, upload_receipt=upload)
            else:
                upload = None
                verify_recovery_services(config, deps, installed, project)
                check_applied_history(config, deps, compatibility, installed)
            catalog = load_release_catalog(config, deps, key, deployment)
            receipt['expiresAt'] = min(catalog['expiresAt'], int(deps.now().timestamp()) + 300)
            entry = highest_release(catalog, installed)
            if entry is None:
                receipt['status'] = 'current'
            else:
                lock, _, _, staged, refs, appended = stage_release(
                    config, deps, key, deployment, installed, entry,
                    discovery=True,
                    **({} if upload is None else {'qualified_ssd_source': upload}),
                )
                # Discovery verifies signed deployment metadata.
                # OCI download and PostgreSQL runtime qualification
                # require an explicit installation request.
                receipt['status'] = 'available'
                receipt['available'] = {
                    'version': lock['tag'], 'gitSha': lock['commit'],
                    'manifestSha256': lock['manifest_sha256'],
                    'backendDigest': lock['images']['backend']['digest'],
                    'frontendDigest': lock['images']['frontend']['digest'],
                    'compatibility': 'append-only-migrations' if appended else 'exact-migrations',
                    'changes': 'Подписанная поставка HomeCloud ' + lock['tag'] + '.',
                }
        finally:
            write_private_file(BASE_DIR / 'status' / 'release-candidate.json',
                               canonical(receipt).encode(), 0o640, GID)
    finally:
        release_operation_locks(descriptors)


def dispatch_bound_ssd_recovery(config, deps, descriptors, *, resume=False):
    """Existing SSD transactions are recoverable even while new SSD updates are blocked."""
    if not os.path.lexists(checkpoint_intent()):
        return False
    intent, _ = read_checkpoint_intent()
    if 'upload_contract' not in intent:
        return False
    verify_ssd_rollback_locks(descriptors)
    require(recover_checkpoint(config, deps, descriptors, resume=resume),
            'bound SSD transaction was not consumed by recovery')
    return True


def resume_ssd(deps, *, channel):
    """Continue an exact signed SSD transaction, never roll back a started DB."""
    require(os.geteuid() == 0 and sys.platform == 'linux', 'SSD resume requires root Linux host')
    require(globals().get('__homecloud_ssd_launcher_protocol__') == SSD_LAUNCHER_PROTOCOL,
            'SSD resume requires the permanent signed launcher')
    config = load_config()
    check_ssd_setup(config, channel)
    descriptors = acquire_operation_locks()
    try:
        verify_ssd_rollback_locks(descriptors)
        try:
            intent, _ = read_checkpoint_intent()
        except FileNotFoundError:
            # The existing bound receipt remains the primary authority.
            # Only a genuinely absent pathname with no live bundle can
            # select the separate exact archived pre-capture terminal.
            require(not _nfs_profile_present(checkpoint_intent()) and not journal_exists(),
                    'SSD resume missing bound checkpoint with active authority')
            status=read_json_root(BASE_DIR/'status'/'current.json',0o640,GID,4096)
            require(replay_nfs_append_empty_terminal(config,deps,descriptors,status.get('manifestSha256'))
                    or replay_nfs_append_precapture_terminal(config,deps,descriptors,status.get('manifestSha256')),
                    'SSD resume requires bound checkpoint or exact archived abort')
            return True
        require(intent.get('upload_contract', {}).get('mode') == 'on',
                'SSD resume requires bound checkpoint')
        identity = intent['candidate']
        if not journal_exists():
            if os.path.lexists(ssd_terminal_receipt_path(intent)):
                # Terminal retirement may have moved the journal before the
                # original worker could clear the checkpoint intent.
                return execute_bound_ssd_forward_transaction(
                    config, deps, load_public_key(), identity, descriptors)
            return recover_checkpoint(config, deps, descriptors, resume=True)
        pending = read_bundle_journal(ssd_recovery=True, dispatch_only=True)
        require(pending is not None and pending['candidate'] == identity
                and pending['previous'] == intent['previous'],
                'SSD resumed identity differs from checkpoint')
        if pending['step'] in SSD_FORWARD_PHASES:
            return execute_bound_ssd_forward_transaction(
                config, deps, load_public_key(), identity, descriptors)
        return recover_checkpoint(config, deps, descriptors, resume=True)
    finally:
        release_operation_locks(descriptors)


NFS_ACTIVATION_FORMAT = 'homecloud-nfs-append-activation-v1'
_NFS_NO_OLD_PROOF = object()
_NFS_ACTIVATION_FIELDS = {'format','manifest_sha256','inventory_sha256','ssd_contract_sha256',
    'local_profile_sha256','old_profile_hex','old_overlay_sha256','desired_profile_sha256',
    'desired_overlay_sha256','desired_authority_sha256'}


def _nfs_sha(raw):
    return None if raw is None else hashlib.sha256(raw).hexdigest()


def _nfs_valid_sha(value):
    return type(value) is str and re.fullmatch(r'[a-f0-9]{64}', value) is not None


def _nfs_read_optional(path, limit):
    return read_upload_config_bytes(path, 0o600, limit) if _nfs_profile_present(path) else None


def _nfs_activation_snapshot(root):
    return {'local': _nfs_read_optional(root / EXTERNAL_PROFILE_NAME, 16384),
            'active': _nfs_read_optional(root / EXTERNAL_NFS_PROFILE_NAME, 16384),
            'overlay': _nfs_read_optional(root / EXTERNAL_OVERLAY_NAME, 32768),
            'pending': read_upload_config_bytes(root / EXTERNAL_NFS_PENDING_NAME, 0o600, 16384)}


def validate_nfs_profile_append(old_raw, desired_raw, parse):
    """The signed planner owns source validation; active approvals are immutable."""
    require(callable(parse), 'signed NFS profile parser unavailable')
    try:
        desired = parse(desired_raw)
        old = parse(old_raw) if old_raw is not None else {}
    except (ValueError,TypeError,KeyError) as error:
        raise Refusal('NFS approval profile invalid') from error
    require(type(old) is dict and type(desired) is dict and 1 <= len(desired) <= 16
            and set(old) <= set(desired) and all(desired[key] == old[key] for key in old)
            and (old_raw is None or old_raw == desired_raw or len(old) < len(desired)),
            'NFS activation must preserve every existing approved source')


def _read_nfs_activation_journal(root):
    raw=_nfs_read_optional(root / EXTERNAL_NFS_ACTIVATION_NAME, 65536)
    if raw is None:
        return None,None
    try:
        value=json.loads(raw,object_pairs_hook=unique_upload_json)
    except (ValueError,RecursionError) as error:
        raise Refusal('invalid NFS activation journal') from error
    require(type(value) is dict and set(value) == _NFS_ACTIVATION_FIELDS
            and value['format'] == NFS_ACTIVATION_FORMAT
            and raw == (canonical(value)+'\n').encode('ascii'), 'invalid NFS activation journal')
    return value,raw


def _nfs_activation_old_profile(receipt):
    value=receipt['old_profile_hex']
    if value is None:
        return None
    require(type(value) is str and 0 < len(value) <= 32768 and len(value)%2 == 0
            and re.fullmatch(r'[a-f0-9]+',value), 'invalid previous NFS approval receipt')
    return bytes.fromhex(value)


def _nfs_activation_state(snapshot,binding,manifest,inventory_raw,ssd,parse,prior=None,expected_old_overlay_sha256=_NFS_NO_OLD_PROOF):
    require(type(binding) is dict and type(binding.get('payload')) is bytes
            and 0 < len(binding['payload']) <= 32768 and _nfs_sha(binding['payload']) == binding.get('sha256')
            and _nfs_valid_sha(binding.get('authority_sha256')) and binding.get('ssd') == ssd
            and _nfs_valid_sha(manifest) and type(inventory_raw) is bytes,
            'invalid signed NFS activation binding')
    expected_authority={'format':'external-libraries-parity-v2',
                        'local_profile_sha256':_nfs_sha(snapshot['local']),
                        'nfs_profile_sha256':_nfs_sha(snapshot['pending']),
                        'overlay_sha256':binding['sha256']}
    require(_nfs_sha(canonical(expected_authority).encode('ascii')) == binding['authority_sha256'],
            'NFS activation profile differs from qualified binding')
    if prior is None:
        old_raw=snapshot['active']
        old_overlay_sha256=_nfs_sha(snapshot['overlay'])
        require(expected_old_overlay_sha256 is not _NFS_NO_OLD_PROOF
                and old_overlay_sha256 == expected_old_overlay_sha256,
                'NFS activation lacks the previously qualified overlay receipt')
    else:
        old_raw=_nfs_activation_old_profile(prior)
        old_overlay_sha256=prior['old_overlay_sha256']
        require(expected_old_overlay_sha256 is _NFS_NO_OLD_PROOF or expected_old_overlay_sha256 == old_overlay_sha256,
                'NFS activation previous overlay authority changed')
    require((old_overlay_sha256 is not None) == (old_raw is not None or snapshot['local'] is not None)
            and (old_overlay_sha256 is None or _nfs_valid_sha(old_overlay_sha256)),
            'invalid previous NFS overlay state')
    validate_nfs_profile_append(old_raw,snapshot['pending'],parse)
    receipt={'format':NFS_ACTIVATION_FORMAT,'manifest_sha256':manifest,'inventory_sha256':_nfs_sha(inventory_raw),
             'ssd_contract_sha256':_nfs_sha(canonical(ssd).encode('ascii')),
             'local_profile_sha256':_nfs_sha(snapshot['local']),
             'old_profile_hex':old_raw.hex() if old_raw is not None else None,
             'old_overlay_sha256':old_overlay_sha256,'desired_profile_sha256':_nfs_sha(snapshot['pending']),
             'desired_overlay_sha256':binding['sha256'],'desired_authority_sha256':binding['authority_sha256']}
    require(prior is None or receipt == prior,'NFS activation replay context changed')
    overlay_sha256=_nfs_sha(snapshot['overlay'])
    if snapshot['active'] == snapshot['pending']:
        if overlay_sha256 == binding['sha256']:
            return receipt,'complete'
        require(overlay_sha256 == old_overlay_sha256,'NFS activation overlay differs from journal')
        return receipt,'profile'
    require(snapshot['active'] == old_raw and overlay_sha256 == old_overlay_sha256,
            'NFS activation profile/overlay differs from journal')
    return receipt,'before'


def publish_nfs_activation_authority(root,binding,manifest,inventory_raw,ssd,parse,*,expected_old_overlay_sha256=_NFS_NO_OLD_PROOF):
    """Stopped, signed caller owns both operation locks. Publish exact append-only
    pending authority. Keep journal until caller verifies rendered Compose.
    Crash after either atomic write is replayable without touching local v1.
    """
    journal=root / EXTERNAL_NFS_ACTIVATION_NAME
    prior,prior_raw=_read_nfs_activation_journal(root)
    snapshot=_nfs_activation_snapshot(root)
    receipt,state=_nfs_activation_state(snapshot,binding,manifest,inventory_raw,ssd,parse,prior,expected_old_overlay_sha256)
    journal_raw=(canonical(receipt)+'\n').encode('ascii')
    if prior is None:
        require(not _nfs_profile_present(journal),'NFS activation journal unexpectedly appeared')
        write_private_file(journal,journal_raw,gid=ROOT_GID)
    else:
        require(prior_raw == journal_raw,'NFS activation journal changed')

    def recheck():
        observed,raw=_read_nfs_activation_journal(root)
        require(observed == receipt and raw == journal_raw,'NFS activation journal changed')
        current=_nfs_activation_snapshot(root)
        checked,next_state=_nfs_activation_state(current,binding,manifest,inventory_raw,ssd,parse,receipt)
        require(checked == receipt,'NFS activation scope changed')
        return current,next_state

    current,state=recheck()
    if state == 'before':
        write_private_file(root / EXTERNAL_NFS_PROFILE_NAME,current['pending'],gid=ROOT_GID)
        current,state=recheck()
        require(state in ('profile','complete'),'NFS profile publication did not complete')
    if state == 'profile':
        write_private_file(root / EXTERNAL_OVERLAY_NAME,binding['payload'],gid=ROOT_GID)
        current,state=recheck()
    require(state == 'complete','NFS activation authority incomplete')
    return receipt


APPEND_ACTIVATION_FORMAT='homecloud-nfs-append-v3-activation-v1'

def append_activation_snapshot(root):
    return {'local':_nfs_read_optional(root/EXTERNAL_PROFILE_NAME,16384), 'nfs':_nfs_read_optional(root/EXTERNAL_NFS_PROFILE_NAME,16384),
            'active':_nfs_read_optional(root/EXTERNAL_NFS_APPEND_PROFILE_NAME,16384),'overlay':_nfs_read_optional(root/EXTERNAL_OVERLAY_NAME,32768),
            'pending':read_upload_config_bytes(root/EXTERNAL_NFS_APPEND_PENDING_NAME,0o600,16384)}

def append_activation_state(snapshot,binding,manifest,inventory,*,prior=None,old_overlay=_NFS_NO_OLD_PROOF):
    require(type(snapshot) is dict and set(snapshot)=={'local','nfs','active','overlay','pending'} and type(binding) is dict and 'append_writer' in binding
            and type(manifest) is str and HASH.fullmatch(manifest) and type(inventory) is bytes,'NFS append activation authority unavailable')
    require(snapshot['active'] is None or snapshot['active']==snapshot['pending'],'approved NFS append profile immutable')
    require(prior is not None or old_overlay is not _NFS_NO_OLD_PROOF,'missing previous verified overlay identity')
    expected={'format':APPEND_ACTIVATION_FORMAT,'manifest_sha256':manifest,'inventory_sha256':_nfs_sha(inventory),
              'ssd_contract_sha256':_nfs_sha(canonical(binding['ssd']).encode('ascii')),'local_profile_sha256':_nfs_sha(snapshot['local']),
              'nfs_profile_sha256':_nfs_sha(snapshot['nfs']),'desired_profile_sha256':_nfs_sha(snapshot['pending']),
              'desired_overlay_sha256':binding['sha256'],'desired_authority_sha256':binding['authority_sha256'],
              'old_overlay_sha256':prior.get('old_overlay_sha256') if prior is not None else old_overlay}
    require(all(v is None or (type(v) is str and HASH.fullmatch(v)) for k,v in expected.items() if k!='format')
            and _nfs_sha(binding['payload'])==binding['sha256'] and (prior is None or prior==expected), 'NFS append activation receipt changed')
    overlay=_nfs_sha(snapshot['overlay'])
    if snapshot['active'] is None:
        require(overlay==expected['old_overlay_sha256'],'prior NFS append overlay differs');state='before'
    elif overlay==expected['desired_overlay_sha256']:
        state='complete'
    else:
        require(overlay==expected['old_overlay_sha256'],'unqualified NFS append overlay');state='profile'
    return expected,state

def publish_append_activation(root,binding,manifest,inventory,*,old_overlay=_NFS_NO_OLD_PROOF):
    journal=root/EXTERNAL_NFS_APPEND_ACTIVATION_NAME
    raw=_nfs_read_optional(journal,8192)
    prior=json.loads(raw,object_pairs_hook=unique_upload_json) if raw is not None else None
    if raw is not None:require(type(prior) is dict and raw==(canonical(prior)+'\n').encode('ascii'),'invalid NFS append activation journal')
    receipt,state=append_activation_state(append_activation_snapshot(root),binding,manifest,inventory,prior=prior,old_overlay=old_overlay)
    expected=(canonical(receipt)+'\n').encode('ascii')
    if prior is None:write_private_file(journal,expected,gid=ROOT_GID)
    def recheck():
        require(read_upload_config_bytes(journal,0o600,8192)==expected,'NFS append activation intent changed')
        snap=append_activation_snapshot(root);checked,step=append_activation_state(snap,binding,manifest,inventory,prior=receipt)
        require(checked==receipt,'NFS append activation authority changed')
        return snap,step
    snap,state=recheck()
    if state=='before':
        write_private_file(root/EXTERNAL_NFS_APPEND_PROFILE_NAME,snap['pending'],gid=ROOT_GID)
        snap,state=recheck()
    if state=='profile':
        write_private_file(root/EXTERNAL_OVERLAY_NAME,binding['payload'],gid=ROOT_GID)
        snap,state=recheck()
    require(state=='complete','NFS append activation incomplete')
    return receipt


CAPTURE_ACTIVATION_FORMAT='homecloud-nfs-capture-activation-v1'

CAPTURE_CUTOVER_FORMAT='homecloud-nfs-capture-cutover-v1'
CAPTURE_CUTOVER_NAME='nfs-capture.pending.json'

def capture_cutover_root(root):
    root=Path(root);st=root.lstat()
    require(root.resolve(strict=True)==root and stat.S_ISDIR(st.st_mode)
            and (st.st_uid,st.st_gid,stat.S_IMODE(st.st_mode))==(ROOT_UID,ROOT_GID,0o711),
            'invalid NFS capture cutover root')
    return root

def validate_capture_cutover(value):
    keys={'format','phase','operationId','manifestSha256','inventorySha256','project','oldOverlaySha256',
          'oldAuthoritySha256','oldGeneration','roleIds','inhibitorIdentity','runtimeSha256','ssdContractSha256'}
    phase=value.get('phase') if type(value) is dict else None
    require(phase in ('drained','stopped','published','starting','committing'),'invalid NFS capture cutover phase')
    if phase in ('published','starting','committing'):keys.add('publication')
    if phase=='committing':keys.update(('newGeneration','newRoleIds'))
    require(type(value) is dict and set(value)==keys and value['format']==CAPTURE_CUTOVER_FORMAT
            and all(type(value[k]) is str and HASH.fullmatch(value[k])
                for k in ('operationId','manifestSha256','inventorySha256','oldOverlaySha256','oldAuthoritySha256','runtimeSha256','ssdContractSha256'))
            and type(value['project']) is str and re.fullmatch(r'[a-z0-9][a-z0-9_-]*',value['project']),
            'invalid NFS capture drain intent')
    g=validate_append_generation_receipt(value['oldGeneration'])
    roles=value['roleIds'];identity=value['inhibitorIdentity']
    require(g['phase']=='active' and g['authoritySha256']==value['oldAuthoritySha256']
            and type(roles) is dict and set(roles) in ({'db','backend','frontend','ingress'},{'db','backend','frontend','ingress','preview-worker'})
            and all(type(cid) is str and HASH.fullmatch(cid) for cid in roles.values())
            and len(set(roles.values()))==len(roles) and g['containerId'] not in roles.values()
            and type(identity) is list and len(identity)==2 and all(type(n) is int and n>0 for n in identity),
            'invalid NFS capture drain identity')
    if phase in ('published','starting','committing'):
        receipt=value['publication']
        receipt_keys={'format','manifest_sha256','inventory_sha256','ssd_contract_sha256','local_profile_sha256',
                      'nfs_profile_sha256','append_profile_sha256','capability_sha256','old_overlay_sha256',
                      'old_authority_sha256','new_overlay_sha256','new_authority_sha256',
                      'retired_generation_id','retired_generation_sha256'}
        require(type(receipt) is dict and set(receipt)==receipt_keys and receipt['format']==CAPTURE_ACTIVATION_FORMAT
                and all(_nfs_valid_sha(receipt[k]) for k in receipt_keys-{'format','local_profile_sha256','nfs_profile_sha256','retired_generation_id'})
                and all(receipt[k] is None or _nfs_valid_sha(receipt[k]) for k in ('local_profile_sha256','nfs_profile_sha256'))
                and receipt['manifest_sha256']==value['manifestSha256'] and receipt['inventory_sha256']==value['inventorySha256']
                and receipt['ssd_contract_sha256']==value['ssdContractSha256']
                and receipt['old_overlay_sha256']==value['oldOverlaySha256'] and receipt['old_authority_sha256']==value['oldAuthoritySha256']
                and receipt['new_overlay_sha256']!=value['oldOverlaySha256'] and receipt['new_authority_sha256']!=value['oldAuthoritySha256']
                and receipt['retired_generation_id']==g['generationId']
                and receipt['retired_generation_sha256']==_nfs_sha(canonical(dict(g,phase='retired')).encode('ascii')),
                'invalid NFS capture cutover publication receipt')
        authority={'format':'external-libraries-parity-v3','local_profile_sha256':receipt['local_profile_sha256'],
                   'nfs_profile_sha256':receipt['nfs_profile_sha256'],'nfs_append_profile_sha256':receipt['append_profile_sha256'],
                   'overlay_sha256':receipt['old_overlay_sha256']}
        require(_nfs_sha(canonical(authority).encode('ascii'))==receipt['old_authority_sha256'],'NFS capture old receipt authority differs')
        authority.update(format='external-libraries-parity-v3-capture-v1',nfs_capture_capability_sha256=receipt['capability_sha256'],
                         overlay_sha256=receipt['new_overlay_sha256'])
        require(_nfs_sha(canonical(authority).encode('ascii'))==receipt['new_authority_sha256'],'NFS capture new receipt authority differs')
    if phase=='committing':
        new=validate_append_generation_receipt(value['newGeneration']);new_roles=value['newRoleIds']
        require(new['phase']=='active' and new['generationId']!=g['generationId'] and new['containerId']!=g['containerId']
                and new['sourceIdentity']==g['sourceIdentity'] and new['authoritySha256']==value['publication']['new_authority_sha256']
                and type(new_roles) is dict and set(new_roles)==set(roles) and new_roles.get('backend')!=roles['backend']
                and all(_nfs_valid_sha(cid) for cid in new_roles.values())
                and len(set(new_roles.values()))==len(new_roles) and new['containerId'] not in new_roles.values()
                and g['containerId'] not in new_roles.values(),'invalid NFS capture new runtime identity')
    return dict(value)

def read_capture_cutover(root):
    root=capture_cutover_root(root);raw=_nfs_read_optional(root/CAPTURE_CUTOVER_NAME,8192)
    if raw is None:return None
    try:state=validate_capture_cutover(json.loads(raw,object_pairs_hook=unique_upload_json))
    except (ValueError,TypeError,UnicodeError,RecursionError) as error:raise Refusal('invalid NFS capture drain journal') from error
    require(raw==(canonical(state)+'\n').encode('ascii'),'noncanonical NFS capture drain journal')
    return state

def capture_inhibitor_stage(root,operation):
    require(type(operation) is str and HASH.fullmatch(operation),'invalid NFS capture operation')
    return root/('.nfs-capture-inhibit-'+operation+'.stage')

def finish_capture_inhibitor_publication(root,state):
    """Replay publication only for the exact root-owned predeclared inode."""
    root=capture_cutover_root(root);state=validate_capture_cutover(state)
    require(state['phase']=='drained' and read_capture_cutover(root)==state,'NFS capture drain intent changed')
    operation=state['operationId'];identity=state['inhibitorIdentity']
    stage=capture_inhibitor_stage(root,operation);marker=root/'maintenance.inhibit'
    body=b'homecloud-maintenance-v1\n'
    if not _nfs_profile_present(marker):
        require(nas_stage_file_identity(stage,body,operation=operation)==(identity,1),
                'NFS capture inhibitor before publication differs')
        os.link(stage,marker,follow_symlinks=False);fsync_dir(root)
    observed,links=nas_stage_file_identity(marker,body,operation=operation)
    require(observed==identity,'NFS capture inhibitor belongs to another operation')
    if _nfs_profile_present(stage):
        require(links==2 and nas_stage_file_identity(stage,body,operation=operation)==(identity,2),
                'NFS capture staged inhibitor differs')
        stage.unlink();fsync_dir(root)
    require(nas_stage_file_identity(marker,body,operation=operation)==(identity,1) and read_capture_cutover(root)==state,
            'NFS capture drain fence not durable')
    nas_verify_fence_file(marker,body,identity,operation=operation)

def begin_capture_cutover(root,old,manifest,inventory,project,active,role_ids,confirm_handoff,*,runtime_sha256):
    """Publish a durable admission fence only while the caller owns live drain.
    No project mutation is performed by this function.
    """
    import secrets
    root=capture_cutover_root(root);require(callable(confirm_handoff),'NFS capture drain lease unavailable')
    require(read_capture_cutover(root) is None and not _nfs_profile_present(root/'maintenance.inhibit'),
            'NFS capture cutover fence already exists')
    require(external_binding_has_append(old) and type(old['payload']) is bytes and _nfs_sha(old['payload'])==old['sha256']
            and type(inventory) is bytes and type(old.get('ssd')) is dict and old['ssd'].get('mode')=='on',
            'NFS capture old overlay missing')
    active=validate_append_generation_receipt(active);operation=secrets.token_hex(32)
    state={'format':CAPTURE_CUTOVER_FORMAT,'phase':'drained','operationId':operation,
           'manifestSha256':manifest,'inventorySha256':_nfs_sha(inventory),'project':project,
           'oldOverlaySha256':old['sha256'],'oldAuthoritySha256':old['authority_sha256'],
           'oldGeneration':active,'roleIds':role_ids,'inhibitorIdentity':[1,1],
           'runtimeSha256':runtime_sha256,'ssdContractSha256':_nfs_sha(canonical(old['ssd']).encode('ascii'))}
    validate_capture_cutover(state) # validate entire intent before creating anything
    confirm_handoff();confirm_handoff()
    stage=capture_inhibitor_stage(root,operation);body=b'homecloud-maintenance-v1\n'
    identity=nas_exclusive_private_file(stage,body,operation=operation)
    require(nas_stage_file_identity(stage,body,operation=operation)==(identity,1),'NFS capture staged inhibitor changed')
    state['inhibitorIdentity']=identity
    validate_capture_cutover(state)
    require(read_capture_cutover(root) is None and not _nfs_profile_present(root/'maintenance.inhibit'),
            'NFS capture cutover fence appeared')
    # This root-owned file itself inhibits fresh admission once persisted.
    write_private_file(root/CAPTURE_CUTOVER_NAME,(canonical(state)+'\n').encode('ascii'),gid=ROOT_GID)
    finish_capture_inhibitor_publication(root,state)
    return state


def capture_verify_fence(root,state):
    """Read-only validation of the exact enclosing intent and inhibitor ownership.
    Only drained can have a pre-link stage; starting can have an interrupted
    removal. All other phases require their exact durable fence state.
    """
    root=capture_cutover_root(root);state=validate_capture_cutover(state)
    require(read_capture_cutover(root)==state,'NFS capture cutover intent changed')
    marker=root/'maintenance.inhibit';stage=capture_inhibitor_stage(root,state['operationId'])
    body=b'homecloud-maintenance-v1\n';identity=state['inhibitorIdentity'];phase=state['phase']
    if _nfs_profile_present(marker):
        require(phase!='committing','NFS capture committing inhibitor must be absent')
        found,links=nas_stage_file_identity(marker,body,operation=state['operationId'])
        require(found==identity,'NFS capture inhibitor belongs to another operation')
        if _nfs_profile_present(stage):
            require(phase=='drained' and links==2 and nas_stage_file_identity(stage,body,operation=state['operationId'])==(identity,2),
                    'NFS capture staged inhibitor differs')
        else:
            require(links==1,'NFS capture inhibitor has foreign links')
            nas_verify_fence_file(marker,body,identity,operation=state['operationId'])
    else:
        if phase=='drained':
            require(nas_stage_file_identity(stage,body,operation=state['operationId'])==(identity,1),
                    'NFS capture drain inhibitor not proved')
        else:
            require(phase in ('starting','committing') and not _nfs_profile_present(stage),
                    'NFS capture inhibitor disappeared during cutover')
    return state


def capture_persist_phase(root,state,next_state):
    expected={'drained':'stopped','stopped':'published','published':'starting','starting':'committing'}
    require(expected.get(state['phase'])==next_state['phase']
            and all(next_state[k]==v for k,v in state.items() if k!='phase'),
            'NFS capture cutover phase or immutable proof changed')
    validate_capture_cutover(next_state);capture_verify_fence(root,state)
    write_private_file(root/CAPTURE_CUTOVER_NAME,(canonical(next_state)+'\n').encode('ascii'),gid=ROOT_GID)
    require(read_capture_cutover(root)==next_state,'NFS capture cutover phase not durable')
    return next_state


def capture_mark_stopped(root,state,retired,confirm_stopped):
    require(state.get('phase')=='drained' and callable(confirm_stopped)
            and validate_append_generation_receipt(retired)==dict(state['oldGeneration'],phase='retired'),
            'NFS capture exact old retirement missing')
    capture_verify_fence(root,state)
    require(_nfs_profile_present(root/'maintenance.inhibit') and not _nfs_profile_present(capture_inhibitor_stage(root,state['operationId'])),
            'NFS capture drain marker not fully published')
    confirm_stopped()
    return capture_persist_phase(root,state,dict(state,phase='stopped'))


def capture_verify_publication(root,state,*,inner_required=False):
    """Compare the complete inner receipt with the outer durable copy and
    physical root-owned profile files. Never adopt an edited inner receipt.
    """
    validate_capture_cutover(state);receipt=state['publication'];base=root.parent
    journal=base/EXTERNAL_NFS_CAPTURE_ACTIVATION_NAME
    raw=_nfs_read_optional(journal,8192)
    require((raw is None and not inner_required) or raw==(canonical(receipt)+'\n').encode('ascii'),
            'NFS capture inner publication receipt changed')
    snapshot=capture_activation_snapshot(base)
    require(snapshot['active']==snapshot['pending'] and snapshot['active'] is not None
            and _nfs_sha(snapshot['active'])==receipt['capability_sha256']
            and _nfs_sha(snapshot['append'])==receipt['append_profile_sha256']
            and _nfs_sha(snapshot['local'])==receipt['local_profile_sha256']
            and _nfs_sha(snapshot['nfs'])==receipt['nfs_profile_sha256']
            and _nfs_sha(snapshot['overlay'])==receipt['new_overlay_sha256'],
            'NFS capture committed profile or overlay changed')
    return journal,raw


def capture_mark_published(root,state,receipt,confirm_stopped):
    require(state.get('phase')=='stopped' and callable(confirm_stopped),'NFS capture publication requires stopped cutover')
    next_state=dict(state,phase='published',publication=receipt)
    capture_verify_fence(root,state);capture_verify_publication(root,next_state,inner_required=True)
    confirm_stopped();capture_verify_publication(root,next_state,inner_required=True)
    return capture_persist_phase(root,state,next_state)


def capture_finish_publication(root,state):
    require(state.get('phase')=='published','NFS capture journal retirement requires durable publication')
    capture_verify_fence(root,state)
    journal,raw=capture_verify_publication(root,state)
    if raw is not None:journal.unlink();fsync_dir(journal.parent)
    require(not _nfs_profile_present(journal),'NFS capture inner journal retirement incomplete')
    capture_verify_fence(root,state);capture_verify_publication(root,state)


def capture_complete_start_handoff(root,state):
    require(state.get('phase')=='starting','NFS capture startup handoff requires exact starting phase')
    capture_verify_fence(root,state);journal,_=capture_verify_publication(root,state)
    require(not _nfs_profile_present(journal),'NFS capture inner journal must retire before start')
    marker=root/'maintenance.inhibit'
    if _nfs_profile_present(marker):
        nas_verify_fence_file(marker,b'homecloud-maintenance-v1\n',state['inhibitorIdentity'],operation=state['operationId'])
        marker.unlink();fsync_dir(root)
    require(not _nfs_profile_present(marker),'NFS capture startup inhibitor remains')
    capture_verify_fence(root,state)


def capture_begin_start(root,state,confirm_stopped):
    require(state.get('phase')=='published' and callable(confirm_stopped),'NFS capture startup requires published cutover')
    capture_verify_fence(root,state);journal,_=capture_verify_publication(root,state)
    require(not _nfs_profile_present(journal),'NFS capture inner journal must retire before start')
    confirm_stopped()
    starting=capture_persist_phase(root,state,dict(state,phase='starting'))
    capture_complete_start_handoff(root,starting)
    return starting


def capture_mark_committing(root,state,generation,role_ids,confirm_ready):
    require(state.get('phase')=='starting' and callable(confirm_ready),'NFS capture committing requires startup')
    capture_verify_fence(root,state);journal,_=capture_verify_publication(root,state)
    require(not _nfs_profile_present(journal) and not _nfs_profile_present(root/'maintenance.inhibit'),
            'NFS capture startup handoff incomplete')
    next_state=dict(state,phase='committing',newGeneration=generation,newRoleIds=role_ids)
    validate_capture_cutover(next_state);confirm_ready()
    return capture_persist_phase(root,state,next_state)


def capture_verify_ready_runtime(config,deps,installed,project,proof,state):
    root=CONFIG_PATH.parent/'maintenance';capture_verify_fence(root,state)
    require(state['phase']=='committing' and installed['manifest_sha256']==state['manifestSha256']
            and proof['manifest_sha256']==state['manifestSha256'] and proof['runtime_sha256']==state['runtimeSha256']
            and project==state['project']==proof['project'],
            'NFS capture ready generation differs from committing intent')
    journal,_=capture_verify_publication(root,state)
    require(not _nfs_profile_present(journal),'NFS capture inner journal remains at readiness')
    binding=qualified_external_compose(config,installed);publication=state['publication']
    require(external_binding_has_append(binding) and binding['authority_sha256']==publication['new_authority_sha256']
            and binding['sha256']==publication['new_overlay_sha256'] and binding['ssd']==proof['upload']
            and _nfs_sha(canonical(binding['ssd']).encode('ascii'))==publication['ssd_contract_sha256']
            and {role:value['container_id'] for role,value in proof['containers'].items()}==state['newRoleIds'],
            'NFS capture signed application projection or role identity differs')
    ledger=append_ledger_directory();registered=append_ledger_read(ledger,'active.json')
    old=dict(state['oldGeneration'],phase='retired')
    require(append_ledger_read(ledger,'retired-'+old['generationId']+'.json')==old,
            'NFS capture old retired receipt changed at readiness')
    observed=inspect_qualified_append_writer(config,deps,installed,project,binding)
    require(registered==observed['receipt']==state['newGeneration'] and observed['stopped'] is False
            and not _nfs_profile_present(ledger/'retirement.pending.json'),
            'NFS capture new registered writer changed')
    capture_verify_fence(root,state)


def capture_retire_cutover(root,state,confirm_ready_edge):
    require(state.get('phase')=='committing' and callable(confirm_ready_edge),'NFS capture cutover cannot retire before readiness')
    capture_verify_fence(root,state);journal,_=capture_verify_publication(root,state)
    require(not _nfs_profile_present(journal),'NFS capture inner journal remains')
    confirm_ready_edge();capture_verify_fence(root,state);capture_verify_publication(root,state)
    require(not _nfs_profile_present(journal),'NFS capture inner journal reappeared')
    (root/CAPTURE_CUTOVER_NAME).unlink();fsync_dir(root)
    require(read_capture_cutover(root) is None,'NFS capture cutover intent retirement incomplete')


def capture_project_role_states(config,deps,command,project,roles):
    """Select only exact single Compose service IDs and enumerate the entire
    project, including stopped and one-off containers, before any mutation.
    """
    docker=command[:command.index('compose')]
    require(type(project) is str and re.fullmatch(r'[a-z0-9][a-z0-9_-]*',project),'invalid NFS capture project')
    result={}
    def by_role(role):
        return check_output(config,deps,docker+['ps','--all','--quiet','--no-trunc',
                     '--filter','label=com.docker.compose.project='+project,
                     '--filter','label=com.docker.compose.service='+role],timeout=10)
    for role in sorted(roles):
        cid=by_role(role)
        if not cid:continue
        require(_nfs_valid_sha(cid) and cid not in [v[0] for v in result.values()],'ambiguous NFS capture project role')
        fields=check_output(config,deps,docker+['container','inspect','--format','{{.Id}}\n{{json .Config.Labels}}\n{{json .State}}',cid],timeout=10).splitlines()
        require(len(fields)==3 and fields[0]==cid,'NFS capture container identity changed')
        labels=json.loads(fields[1]);state=json.loads(fields[2]);status=state.get('Status')
        require(type(labels) is dict and all(labels.get('com.docker.compose.'+key)==expected for key,expected in
                  (('project',project),('service',role),('oneoff','False'),('project.working_dir',config['compose_project_dir'])))
                and status in ('running','exited','created') and type(state.get('Pid')) is int
                and all(state.get(key) is False for key in ('Paused','Restarting','Dead'))
                and ((state.get('Running') is True and state['Pid']>0) if status=='running' else
                     (state.get('Running') is False and state['Pid']==0)),
                'NFS capture container role or process state changed')
        result[role]=(cid,status)
    project_ids=check_output(config,deps,docker+['ps','--all','--quiet','--no-trunc','--filter','label=com.docker.compose.project='+project],timeout=10).splitlines()
    require(len(project_ids)==len(result) and set(project_ids)=={x[0] for x in result.values()}
            and all(by_role(role)==(result[role][0] if role in result else '') for role in sorted(roles)),'NFS capture project contains an unowned or changed container')
    return result


def capture_old_role_states(config,deps,command,state):
    validate_capture_cutover(state);roles=state['roleIds']
    observed=capture_project_role_states(config,deps,command,state['project'],set(roles)|{_APPEND_ROLE})
    require(all(role in observed and observed[role][0]==cid and observed[role][1] in ('running','exited')
                for role,cid in roles.items())
            and (_APPEND_ROLE not in observed or (observed[_APPEND_ROLE][0]==state['oldGeneration']['containerId']
                and observed[_APPEND_ROLE][1] in ('running','exited'))),
            'NFS capture old role identity changed')
    return observed


def capture_verify_retired_writer(state,observed):
    expected=dict(state['oldGeneration'],phase='retired');ledger=append_ledger_directory()
    require(_APPEND_ROLE not in observed and append_ledger_read(ledger,'active.json') is None
            and append_ledger_read(ledger,'retired-'+expected['generationId']+'.json')==expected
            and not _nfs_profile_present(ledger/'retirement.pending.json')
            and not _nfs_profile_present(_APPEND_IPC/'generation.json') and not _nfs_profile_present(_APPEND_IPC/'writer.sock'),
            'NFS capture exact old writer retirement not proved')
    return expected


def capture_stop_old_apps(config,deps,descriptors,installed,root,state,binding,confirm_authority,confirm_handoff):
    """Stop only the exact old generation and application IDs. The live SQL
    drain must still be held for retirement and initial app stop. A replay
    with backend already stopped may complete the exact remaining stops only
    after proved retirement and the durable marker; never re-admit writes.
    """
    require(state.get('phase')=='drained' and callable(confirm_authority)
            and (confirm_handoff is None or callable(confirm_handoff)),'NFS capture old stop lacks exact drain')
    command=qualified_compose_command(config,binding,upload_receipt=binding['ssd'])
    docker=command[:command.index('compose')]
    def observe():
        confirm_authority();capture_verify_fence(root,state)
        return capture_old_role_states(config,deps,command,state)
    confirm_authority();capture_verify_fence(root,state);finish_capture_inhibitor_publication(root,state)
    observed=observe();ledger=append_ledger_directory();retired=dict(state['oldGeneration'],phase='retired')
    completed=(append_ledger_read(ledger,'retired-'+retired['generationId']+'.json')==retired
               and not _nfs_profile_present(ledger/'retirement.pending.json'))
    if confirm_handoff is None:
        require(observed['backend'][1]=='exited' and completed,'NFS capture live drain is required while an old writer may run')
        capture_verify_retired_writer(state,observed)
    else:
        require(observed['backend'][1]==observed['db'][1]=='running','NFS capture live drain target stopped')
        confirm_handoff()
    require(close_active_site_edge(config,deps,lock_fds=descriptors),'NFS capture requires closed signed public edge')
    if not completed:
        active=append_ledger_read(ledger,'active.json')
        require(confirm_handoff is not None and (active==state['oldGeneration'] or
                (active is None and _nfs_profile_present(ledger/'retirement.pending.json')
                 and append_ledger_read(ledger,'retired-'+retired['generationId']+'.json')==retired)),
                'NFS capture old writer retirement authority changed')
        if _nfs_profile_present(ledger/'retirement.pending.json'):
            pending=json.loads(read_upload_config_bytes(ledger/'retirement.pending.json',0o600,8192),object_pairs_hook=unique_upload_json)
            require(type(pending) is dict and pending.get('receipt')==state['oldGeneration'],
                    'NFS capture foreign writer retirement intent')
        else:
            require(_APPEND_ROLE in observed,'NFS capture old writer disappeared without retirement intent')
        def closed():
            observe();confirm_handoff()
        require(retire_qualified_append_generation(config,deps,installed,state['project'],binding,closed)==retired,
                'NFS capture writer retirement differs from earlier drain')
    observed=observe();capture_verify_retired_writer(state,observed)
    if confirm_handoff is not None:confirm_handoff()
    still_running=[cid for role,(cid,status) in observed.items() if role!='db' and status=='running']
    if still_running:
        require(observe()==observed,'NFS capture old application changed before stop')
        check_output(config,deps,docker+['stop','--time','30',*still_running],timeout=150)
    observed=observe();capture_verify_retired_writer(state,observed)
    require(all(status=='exited' for role,(_,status) in observed.items() if role!='db'),
            'NFS capture old application stop incomplete')


def capture_finish_old_stop(config,deps,root,state,binding,confirm_authority):
    """Called only after releasing the live PostgreSQL drain session."""
    require(state.get('phase')=='drained' and callable(confirm_authority),'invalid NFS capture database-stop handoff')
    command=qualified_compose_command(config,binding,upload_receipt=binding['ssd']);docker=command[:command.index('compose')]
    def observe():
        confirm_authority();capture_verify_fence(root,state)
        result=capture_old_role_states(config,deps,command,state);capture_verify_retired_writer(state,result)
        require(all(status=='exited' for role,(_,status) in result.items() if role!='db'),
                'NFS capture old application still running')
        return result
    observed=observe()
    if observed['db'][1]=='running':
        require(observe()==observed,'NFS capture database changed before stop')
        check_output(config,deps,docker+['stop','--time','30',observed['db'][0]],timeout=60)
    def stopped():
        require(all(status=='exited' for _,status in observe().values()),'NFS capture old project stop incomplete')
    stopped()
    return capture_mark_stopped(root,state,dict(state['oldGeneration'],phase='retired'),stopped)


def capture_qualify_start_selection(config,deps,installed,command,root,state,binding):
    require(state.get('phase')=='starting','NFS capture application startup lacks its exact phase')
    capture_verify_fence(root,state);journal,_=capture_verify_publication(root,state)
    require(not _nfs_profile_present(journal) and not _nfs_profile_present(root/'maintenance.inhibit')
            and binding['authority_sha256']==state['publication']['new_authority_sha256']
            and binding['sha256']==state['publication']['new_overlay_sha256'],
            'NFS capture committed startup authority differs')
    project=state['project'];roles=state['roleIds']
    observed=capture_project_role_states(config,deps,command,project,set(roles)|{_APPEND_ROLE})
    for role,(cid,status) in observed.items():
        if role==_APPEND_ROLE:continue # separately qualified process/IPC/ledger
        if cid==roles[role] and status=='exited':continue # exact prior stopped container
        require(status in ('running','created') and (role!='backend' or cid!=roles[role]),
                'NFS capture startup encountered a failed or old active backend')
        options={'roles':(role,),'expected_receipt':binding['ssd']}
        if cid==roles[role] and status=='running':
            try:proof=qualify_upload_runtime(config,deps,installed,project,**options)
            except Refusal:proof=qualify_upload_runtime(config,deps,installed,project,capture_startup=True,**options)
        else:
            proof=qualify_upload_runtime(config,deps,installed,project,capture_startup=True,**options)
        require(proof['manifest_sha256']==state['manifestSha256'] and proof['runtime_sha256']==state['runtimeSha256']
                and proof['project']==project and proof['upload']==binding['ssd']
                and set(proof['containers'])=={role} and proof['containers'][role]['container_id']==cid,
                'NFS capture startup role is not the exact signed candidate')
    require(capture_project_role_states(config,deps,command,project,set(roles)|{_APPEND_ROLE})==observed,
            'NFS capture startup roles changed during qualification')
    return observed


def capture_start_writer(config,deps,installed,project,binding,confirm_authority):
    """Resume only the signed new writer. A pre-start crash may leave a
    never-started exact Compose container; no transport/ledger may coexist.
    """
    require(callable(confirm_authority),'NFS capture writer startup lacks authority')
    command=qualified_compose_command(config,binding,upload_receipt=binding['ssd']);docker=command[:command.index('compose')]
    def selected():return check_output(config,deps,command+['ps','--all','-q',_APPEND_ROLE],timeout=10)
    confirm_authority();cid=selected()
    if cid:
        require(_nfs_valid_sha(cid),'ambiguous NFS capture writer startup role')
        observed=inspect_qualified_append_writer(config,deps,installed,project,binding,allow_created=True)
        if observed.get('created') is True:
            ledger=append_ledger_directory()
            def empty():
                require(append_ledger_read(ledger,'active.json') is None and not _nfs_profile_present(ledger/'retirement.pending.json')
                        and not _nfs_profile_present(_APPEND_IPC/'generation.json') and not _nfs_profile_present(_APPEND_IPC/'writer.sock'),
                        'NFS capture prepared writer transport or ledger is already owned')
            empty();confirm_authority()
            require(selected()==cid==observed['containerId'] and inspect_qualified_append_writer(config,deps,installed,project,binding,allow_created=True)==observed,
                    'NFS capture prepared writer changed before start')
            empty();check_output(config,deps,docker+['start',cid],timeout=20)
            deadline=time.monotonic()+60
            while True:
                require(selected()==cid,'NFS capture starting writer changed')
                health=check_output(config,deps,docker+['container','inspect','--format','{{.State.Health.Status}}',cid],timeout=10)
                if health=='healthy':break
                require(health=='starting' and time.monotonic()<deadline,'NFS capture prepared writer did not become ready')
                time.sleep(1)
    confirm_authority()
    result=start_registered_append_writer(config,deps,installed,project,binding)
    confirm_authority()
    return result


def capture_verify_host_authority(config,deps,descriptors,installed,payload,project,ssd,inventory,runtime_hash,root,state):
    verify_ssd_rollback_locks(descriptors)
    require(read_capture_cutover(root)==state,'NFS capture root intent changed')
    assert_no_foreign_operation(**({'capture_state':state} if state is not None else {}))
    require(not journal_exists() and not any(os.path.lexists(path) for path in
            (checkpoint_intent(),BASE_DIR/'status'/'archiving.json',BASE_DIR/'inbox'/'request.json')),
            'NFS capture requires idle signed updater')
    status_path=BASE_DIR/'status'/'current.json'
    if os.path.lexists(status_path):
        status=read_json_root(status_path,0o640,GID,4096,(1,2))
        require(status.get('format')==STATUS_FORMAT and (status.get('status')=='STOP'
                or (status.get('status'),status.get('phase'))==('INSTALLED','COMPLETE')),
                'NFS capture update is not terminal')
    key=load_public_key()
    require(read_installed_lock()==(installed,payload) and verify_local_deployment(config,deps,key)==(installed,payload)
            and verify_recovery_runtime(config,key,signed_updates=True)==(project,runtime_hash)
            and read_upload_lifecycle_inventory()[2]==inventory and read_upload_lifecycle_contract(config,installed)==ssd
            and ssd['mode']=='on','NFS capture signed source, inventory or runtime changed')
    if state is not None:
        require(state['manifestSha256']==installed['manifest_sha256'] and state['inventorySha256']==_nfs_sha(inventory)
                and state['project']==project and state['runtimeSha256']==runtime_hash
                and state['ssdContractSha256']==_nfs_sha(canonical(ssd).encode('ascii')),
                'NFS capture journal belongs to another signed runtime')


def capture_start_application(config,deps,descriptors,installed,root,state,binding,confirm_authority):
    command=qualified_compose_command(config,binding,upload_receipt=binding['ssd'])
    project=state['project'];receipt=state['publication']
    require(state.get('phase')=='starting' and callable(confirm_authority)
            and binding['authority_sha256']==receipt['new_authority_sha256'] and binding['sha256']==receipt['new_overlay_sha256'],
            'NFS capture startup lacks exact signed binding')
    confirm_authority();capture_complete_start_handoff(root,state)
    ledger=append_ledger_directory();old=dict(state['oldGeneration'],phase='retired')
    require(append_ledger_read(ledger,'retired-'+old['generationId']+'.json')==old
            and not _nfs_profile_present(ledger/'retirement.pending.json'),'NFS capture old generation retirement disappeared')
    require(close_active_site_edge(config,deps,lock_fds=descriptors),'NFS capture public edge did not close')
    capture_qualify_start_selection(config,deps,installed,command,root,state,binding)
    generation=capture_start_writer(config,deps,installed,project,binding,confirm_authority)
    require(generation['phase']=='active' and generation['generationId']!=old['generationId']
            and generation['containerId']!=old['containerId'] and generation['sourceIdentity']==old['sourceIdentity']
            and generation['authoritySha256']==binding['authority_sha256'],'NFS capture new writer is not the committed source')
    observed=capture_qualify_start_selection(config,deps,installed,command,root,state,binding)
    require(observed.get(_APPEND_ROLE)==(generation['containerId'],'running'),
            'NFS capture registered writer changed before application start')
    confirm_authority()
    require(capture_qualify_start_selection(config,deps,installed,command,root,state,binding)==observed,
            'NFS capture app selection changed before start')
    # No force-recreate: previously healthy signed roles remain untouched.
    check_output(config,deps,command+['up','--detach','--no-build','--pull','never','--wait','--wait-timeout','180',*sorted(state['roleIds'])],timeout=240)
    confirm_authority()
    proof=qualify_upload_runtime(config,deps,installed,project,expected_receipt=binding['ssd'])
    verify_database_migrations(config,deps,installed)
    require(append_ledger_read(ledger,'active.json')==generation
            and inspect_qualified_append_writer(config,deps,installed,project,binding)['receipt']==generation
            and qualify_upload_runtime(config,deps,installed,project,expected_receipt=binding['ssd'])==proof,
            'NFS capture startup readiness changed')
    confirm_authority()
    return generation,proof


def drive_capture_cutover(config,deps,descriptors,installed,payload,project,ssd,inventory,runtime_hash,root,state):
    """Explicit same-generation cutover and replay, while owning both locks.
    No publication can occur before the prior exact writer is retired and
    the old application is stopped. Each subsequent transition is durable.
    """
    def host():
        capture_verify_host_authority(config,deps,descriptors,installed,payload,project,ssd,inventory,runtime_hash,root,state)
    host()
    if state is None:
        require(not _nfs_profile_present(root.parent/EXTERNAL_NFS_CAPTURE_PROFILE_NAME)
                and not _nfs_profile_present(root.parent/EXTERNAL_NFS_CAPTURE_PENDING_NAME),
                'NFS capture capability is already active or has an unowned pending proof')
        old=qualified_external_compose(config,installed)
        require(external_binding_has_append(old) and old['ssd']==ssd,'NFS capture requires exact existing v3 binding')
        proof=qualify_upload_runtime(config,deps,installed,project,expected_receipt=ssd)
        require(proof['manifest_sha256']==installed['manifest_sha256'] and proof['runtime_sha256']==runtime_hash
                and proof['project']==project and proof['upload']==ssd,'NFS capture old signed runtime differs')
        verify_database_migrations(config,deps,installed)
        observed=inspect_qualified_append_writer(config,deps,installed,project,old);active=observed['receipt']
        ledger=append_ledger_directory()
        require(append_ledger_read(ledger,'active.json')==active and not _nfs_profile_present(ledger/'retirement.pending.json'),
                'NFS capture requires the exact registered active old writer')
        roles={role:value['container_id'] for role,value in proof['containers'].items()}
        command=qualified_compose_command(config,old,upload_receipt=ssd)
        require(capture_project_role_states(config,deps,command,project,set(roles)|{_APPEND_ROLE})==
                {r:(cid,'running') for r,cid in dict(roles,**{_APPEND_ROLE:active['containerId']}).items()},
                'NFS capture exact old project roles differ')
        factory,confirm_runtime=bind_ssd_drain_session(config,deps,installed,project,ssd)
        with ssd_update_drain(factory,confirm_runtime,timeout=120) as handoff:
            def confirm():
                host();handoff()
                require(qualified_external_compose(config,installed)==old and qualify_upload_runtime(config,deps,installed,project,expected_receipt=ssd)==proof
                        and inspect_qualified_append_writer(config,deps,installed,project,old)==observed
                        and append_ledger_read(ledger,'active.json')==active,'NFS capture old generation changed under drain')
            state=begin_capture_cutover(root,old,installed['manifest_sha256'],inventory,project,active,roles,confirm,runtime_sha256=runtime_hash)
            capture_stop_old_apps(config,deps,descriptors,installed,root,state,old,host,handoff)
        state=capture_finish_old_stop(config,deps,root,state,old,host)
    elif state['phase']=='drained':
        old=qualified_external_compose(config,installed)
        require(external_binding_has_append(old) and old['sha256']==state['oldOverlaySha256']
                and old['authority_sha256']==state['oldAuthoritySha256'],'NFS capture old replay binding changed')
        command=qualified_compose_command(config,old,upload_receipt=ssd)
        observed=capture_old_role_states(config,deps,command,state)
        if observed['backend'][1]=='running':
            require(observed['db'][1]=='running','NFS capture old database stopped before its backend')
            factory,confirm_runtime=bind_ssd_drain_session(config,deps,installed,project,ssd)
            with ssd_update_drain(factory,confirm_runtime,timeout=120) as handoff:
                capture_stop_old_apps(config,deps,descriptors,installed,root,state,old,host,handoff)
        else:
            capture_stop_old_apps(config,deps,descriptors,installed,root,state,old,host,None)
        state=capture_finish_old_stop(config,deps,root,state,old,host)

    def old_stopped():
        host()
        base=base_compose_command(config,upload_receipt=ssd)
        edge=qualified_active_site_edge(config,deps=deps)
        require(edge is not None,'NFS capture requires the signed site edge')
        selection=capture_old_role_states(config,deps,base+['-f',edge['path']],state)
        capture_verify_retired_writer(state,selection)
        require(all(status=='exited' for _,status in selection.values()),'NFS capture old project restarted')

    if state['phase']=='stopped':
        old_stopped()
        binding,receipt=publish_stopped_capture_binding(config,deps,descriptors,installed,payload,project,
                                                          state['oldGeneration']['generationId'],old_stopped)
        require(binding['authority_sha256']==receipt['new_authority_sha256'] and binding['sha256']==receipt['new_overlay_sha256'],
                'NFS capture publication binding differs')
        state=capture_mark_published(root,state,receipt,old_stopped)
    if state['phase']=='published':
        old_stopped();capture_finish_publication(root,state)
        binding=qualified_external_compose(config,installed)
        require(external_binding_has_append(binding) and binding['authority_sha256']==state['publication']['new_authority_sha256']
                and binding['sha256']==state['publication']['new_overlay_sha256'] and binding['ssd']==ssd,
                'NFS capture committed startup plan differs')
        state=capture_begin_start(root,state,old_stopped)
    if state['phase']=='starting':
        host();binding=qualified_external_compose(config,installed)
        generation,proof=capture_start_application(config,deps,descriptors,installed,root,state,binding,host)
        roles={role:value['container_id'] for role,value in proof['containers'].items()}
        def ready():
            host()
            require(qualify_upload_runtime(config,deps,installed,project,expected_receipt=ssd)==proof
                    and append_ledger_read(append_ledger_directory(),'active.json')==generation
                    and inspect_qualified_append_writer(config,deps,installed,project,binding)['receipt']==generation,
                    'NFS capture final qualified runtime changed')
        state=capture_mark_committing(root,state,generation,roles,ready)
    require(state['phase']=='committing','NFS capture has not reached committing')
    host()
    # A previous crash may have left READY open; close and requalify before
    # retiring the admission fence, preserving any independent manual pause.
    require(close_active_site_edge(config,deps,lock_fds=descriptors),'NFS capture cannot re-prove the signed public edge')
    def edge_ready():
        host()
        proof=qualify_upload_runtime(config,deps,installed,project,expected_receipt=ssd)
        capture_verify_ready_runtime(config,deps,installed,project,proof,state)
        require(open_active_site_edge(config,deps,descriptors,capture_state=state),'NFS capture signed public edge not ready')
    capture_retire_cutover(root,state,edge_ready)


def require_capture_recovery_helper(helper):
    require(type(helper) is dict and helper.get('NFS_CAPTURE_REFERENCE_RECOVERY_PROTOCOL')=='nfs-capture-reference-only-v1'
            and callable(helper.get('ordinary_ssd_append_reference_inventory'))
            and isinstance(helper.get('ConfigError'),type) and issubclass(helper['ConfigError'],Exception),
            'signed recovery helper cannot checkpoint NFS capture projection')


def activate_external_nfs_capture_libraries(deps,*,channel=None):
    """Explicit root-only operator action, with exact durable replay. The
    initial signed update itself does not activate the new NAS capability.
    """
    require(NFS_APPEND_RUNTIME_ENABLED and os.geteuid()==0 and sys.platform=='linux'
            and globals().get('__homecloud_ssd_launcher_protocol__')==SSD_LAUNCHER_PROTOCOL,
            'NFS capture activation requires the permanent signed Linux launcher')
    config=load_config();channel=configured_channel(config) if channel is None else channel
    check_ssd_setup(config,channel);descriptors=acquire_operation_locks()
    try:
        verify_ssd_rollback_locks(descriptors);key=load_public_key();installed,payload=read_installed_lock()
        require(verify_local_deployment(config,deps,key)==(installed,payload)
                and 'AddNfsResumableCapture1792834500000' in installed.get('schema_migrations',[]),
                'NFS capture requires the exact installed signed capture migration')
        require_bound_runtime_launcher(config,installed);verify_ssd_update_source_protocol(config,installed)
        preflight=load_signed_module(config,installed,'preflight.py',directory='deploy/linux')
        require(preflight.get('EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL')==EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL
                and all(callable(preflight.get(name)) for name in ('observe_nfs_capture_capability','project_qualified_capture_envelope')),
                'signed capture capability proof is missing')
        require_external_checkpoint_helper(load_signed_module(config,installed,'update-backup.py'),append=True)
        require_capture_recovery_helper(load_signed_module(config,installed,'recovery_config.py',directory='scripts'))
        require_append_tmpfiles()
        project,runtime_hash=verify_recovery_runtime(config,key,signed_updates=True)
        ssd=read_upload_lifecycle_contract(config,installed);inventory=read_upload_lifecycle_inventory()[2]
        root=CONFIG_PATH.parent/'maintenance';state=read_capture_cutover(root)
        capture_verify_host_authority(config,deps,descriptors,installed,payload,project,ssd,inventory,runtime_hash,root,state)
        require(qualified_active_site_edge(config,deps=deps) is not None,'NFS capture activation requires the signed site edge')
        if state is None and _nfs_profile_present(root.parent/EXTERNAL_NFS_CAPTURE_PROFILE_NAME):
            binding=qualified_external_compose(config,installed)
            require(external_binding_has_append(binding) and 'HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES' in binding['append_writer'].get('environment',{}),
                    'active capture capability lacks signed runtime proof')
            proof=qualify_upload_runtime(config,deps,installed,project,expected_receipt=ssd)
            observed=inspect_qualified_append_writer(config,deps,installed,project,binding)
            require(append_ledger_read(append_ledger_directory(),'active.json')==observed['receipt']
                    and proof['manifest_sha256']==installed['manifest_sha256'] and proof['runtime_sha256']==runtime_hash,
                    'active capture capability is not ready')
            verify_database_migrations(config,deps,installed)
            print('NFS_CAPTURE_ALREADY_ACTIVE');return
        drive_capture_cutover(config,deps,descriptors,installed,payload,project,ssd,inventory,runtime_hash,root,state)
        print('NFS_CAPTURE_ACTIVATED')
    finally:release_operation_locks(descriptors)


def capture_activation_snapshot(root):
    return {'local':_nfs_read_optional(root/EXTERNAL_PROFILE_NAME,16384),
            'nfs':_nfs_read_optional(root/EXTERNAL_NFS_PROFILE_NAME,16384),
            'append':read_upload_config_bytes(root/EXTERNAL_NFS_APPEND_PROFILE_NAME,0o600,16384),
            'active':_nfs_read_optional(root/EXTERNAL_NFS_CAPTURE_PROFILE_NAME,4096),
            'pending':read_upload_config_bytes(root/EXTERNAL_NFS_CAPTURE_PENDING_NAME,0o600,4096),
            'overlay':read_upload_config_bytes(root/EXTERNAL_OVERLAY_NAME,0o600,32768)}

def reconstruct_capture_previous_binding(snapshot,new):
    """Recover the preceding v3 plan from the freshly signed capture projection.
    Only the exact equal pair of capability keys is removed. No old overlay is
    read as trusted configuration; first admission compares with live old plan,
    interrupted replay compares with the durable receipt.
    """
    import copy
    reader='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES'
    writer='HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES'
    require(type(new) is dict and type(new.get('backend')) is dict and type(new.get('append_writer')) is dict
            and type(new.get('payload')) is bytes and new['payload']==(canonical({'services':{'backend':new['backend'],
            'nfs-append-writer':new['append_writer']}})+'\n').encode('ascii') and _nfs_sha(new['payload'])==new.get('sha256'),
            'invalid signed NFS capture projection')
    base=copy.deepcopy(new)
    re,wr=base['backend'].get('environment'),base['append_writer'].get('environment')
    require(type(re) is dict and type(wr) is dict and type(re.get(reader)) is str and bool(re[reader])
            and re[reader]==wr.get(writer) and writer not in re and reader not in wr,
            'invalid paired NFS capture projection')
    authority={'format':'external-libraries-parity-v3-capture-v1','local_profile_sha256':_nfs_sha(snapshot['local']),
               'nfs_profile_sha256':_nfs_sha(snapshot['nfs']),'nfs_append_profile_sha256':_nfs_sha(snapshot['append']),
               'nfs_capture_capability_sha256':_nfs_sha(snapshot['pending']),'overlay_sha256':new['sha256']}
    require(_nfs_sha(canonical(authority).encode('ascii'))==new.get('authority_sha256'),
            'NFS capture projection authority differs')
    del re[reader];del wr[writer]
    base['payload']=(canonical({'services':{'backend':base['backend'],'nfs-append-writer':base['append_writer']}})+'\n').encode('ascii')
    base['sha256']=_nfs_sha(base['payload'])
    del authority['nfs_capture_capability_sha256']
    authority.update(format='external-libraries-parity-v3',overlay_sha256=base['sha256'])
    base['authority_sha256']=_nfs_sha(canonical(authority).encode('ascii'))
    return base


def capture_activation_state(snapshot,old,new,manifest,inventory,retired,*,prior=None):
    """Pure same-profile transition. Caller must independently prove retirement,
    stopped project and the actual native capability, not just parse a receipt.
    """
    require(type(snapshot) is dict and set(snapshot)=={'local','nfs','append','active','pending','overlay'}
            and all(type(snapshot[k]) is bytes for k in ('append','pending','overlay'))
            and all(snapshot[k] is None or type(snapshot[k]) is bytes for k in ('local','nfs','active'))
            and type(manifest) is str and HASH.fullmatch(manifest) and type(inventory) is bytes,
            'NFS capture activation authority unavailable')
    require(snapshot['active'] is None or snapshot['active']==snapshot['pending'],'approved NFS capture capability is immutable')
    retired=validate_append_generation_receipt(retired)
    try:capability=json.loads(snapshot['pending'],object_pairs_hook=unique_upload_json)
    except (ValueError,TypeError,UnicodeError,RecursionError) as error:raise Refusal('invalid NFS capture capability') from error
    require(type(capability) is dict and set(capability)=={'format','profileSha256','sourceIdentity','allocation'}
            and capability=={'format':'homecloud-nfs-capture-capability-v1','profileSha256':_nfs_sha(snapshot['append']),
                             'sourceIdentity':retired['sourceIdentity'],'allocation':'native-fallocate-statx-v1'}
            and snapshot['pending']==(canonical(capability)+'\n').encode('ascii'),
            'NFS capture capability is not the retired writer source')
    require(all(type(b) is dict and 'append_writer' in b and type(b.get('payload')) is bytes
                and _nfs_sha(b['payload'])==b.get('sha256') for b in (old,new))
            and old.get('ssd')==new.get('ssd') and type(old.get('ssd')) is dict
            and old['ssd'].get('mode')=='on' and old['sha256']!=new['sha256'],
            'NFS capture requires distinct exact paired overlay and unchanged SSD contract')
    authority={'format':'external-libraries-parity-v3','local_profile_sha256':_nfs_sha(snapshot['local']),
               'nfs_profile_sha256':_nfs_sha(snapshot['nfs']),'nfs_append_profile_sha256':_nfs_sha(snapshot['append']),
               'overlay_sha256':old['sha256']}
    expected_old=_nfs_sha(canonical(authority).encode('ascii'))
    authority.update(format='external-libraries-parity-v3-capture-v1',nfs_capture_capability_sha256=_nfs_sha(snapshot['pending']),
                     overlay_sha256=new['sha256'])
    expected_new=_nfs_sha(canonical(authority).encode('ascii'))
    require(old.get('authority_sha256')==expected_old and new.get('authority_sha256')==expected_new
            and retired['phase']=='retired' and retired['authoritySha256']==expected_old,
            'NFS capture activation requires exact old retired authority')
    receipt={'format':CAPTURE_ACTIVATION_FORMAT,'manifest_sha256':manifest,'inventory_sha256':_nfs_sha(inventory),
             'ssd_contract_sha256':_nfs_sha(canonical(old['ssd']).encode('ascii')),
             'local_profile_sha256':_nfs_sha(snapshot['local']),'nfs_profile_sha256':_nfs_sha(snapshot['nfs']),
             'append_profile_sha256':_nfs_sha(snapshot['append']),'capability_sha256':_nfs_sha(snapshot['pending']),
             'old_overlay_sha256':old['sha256'],'old_authority_sha256':expected_old,
             'new_overlay_sha256':new['sha256'],'new_authority_sha256':expected_new,
             'retired_generation_id':retired['generationId'],'retired_generation_sha256':_nfs_sha(canonical(retired).encode('ascii'))}
    require(prior is None or prior==receipt,'NFS capture activation intent changed')
    if snapshot['active'] is None:
        require(snapshot['overlay']==old['payload'],'unqualified NFS capture previous overlay')
        state='before'
    else:
        require(prior is not None,'unowned NFS capture publication')
        if snapshot['overlay']==old['payload']:state='capability'
        else:
            require(snapshot['overlay']==new['payload'],'unqualified NFS capture overlay')
            state='complete'
    return receipt,state

def publish_capture_activation(root,old,new,manifest,inventory,retired):
    """Publish only exact root capability and overlay with durable replay.
    Never change v3 approval, writer processes or remove the intent here.
    """
    journal=root/EXTERNAL_NFS_CAPTURE_ACTIVATION_NAME
    raw=_nfs_read_optional(journal,8192)
    prior=json.loads(raw,object_pairs_hook=unique_upload_json) if raw is not None else None
    if raw is not None:require(type(prior) is dict and raw==(canonical(prior)+'\n').encode('ascii'),'invalid NFS capture activation journal')
    receipt,state=capture_activation_state(capture_activation_snapshot(root),old,new,manifest,inventory,retired,prior=prior)
    expected=(canonical(receipt)+'\n').encode('ascii')
    if prior is None:
        require(not _nfs_profile_present(journal),'unexpected NFS capture activation journal')
        write_private_file(journal,expected,gid=ROOT_GID)
    def recheck():
        require(read_upload_config_bytes(journal,0o600,8192)==expected,'NFS capture activation journal changed')
        snap=capture_activation_snapshot(root)
        checked,step=capture_activation_state(snap,old,new,manifest,inventory,retired,prior=receipt)
        require(checked==receipt,'NFS capture activation scope changed')
        return snap,step
    snap,state=recheck()
    if state=='before':
        write_private_file(root/EXTERNAL_NFS_CAPTURE_PROFILE_NAME,snap['pending'],gid=ROOT_GID)
        snap,state=recheck()
        require(state in ('capability','complete'),'NFS capture capability publication incomplete')
    if state=='capability':
        write_private_file(root/EXTERNAL_OVERLAY_NAME,new['payload'],gid=ROOT_GID)
        snap,state=recheck()
    require(state=='complete','NFS capture activation incomplete')
    return receipt


def publish_stopped_capture_binding(config,deps,descriptors,installed,payload,project,retired_generation_id,confirm_stopped):
    """Prepare and verify the stopped-stack cutover, leaving its journal intact.

    The owning signed coordinator supplies the independently durable drain and
    startup inhibition check. This routine cannot stop/start services, clear a
    marker, retire an unobserved generation, or reopen the public edge.
    """
    require(callable(confirm_stopped) and type(retired_generation_id) is str and _APPEND_UUID.fullmatch(retired_generation_id)
            and type(project) is str and re.fullmatch(r'[a-z0-9][a-z0-9_-]*',project),
            'NFS capture requires exact stopped activation authority')
    root=CONFIG_PATH.parent;key=load_public_key();journal=root/EXTERNAL_NFS_CAPTURE_ACTIVATION_NAME
    ledger=append_ledger_directory();retired_name='retired-'+retired_generation_id+'.json'
    retired=append_ledger_read(ledger,retired_name)
    require(retired is not None and retired['phase']=='retired','NFS capture requires registered retired generation')
    inventory=read_upload_lifecycle_inventory()[2];ssd=read_upload_lifecycle_contract(config,installed)
    require(ssd['mode']=='on','NFS capture requires SSD ON')
    base=base_compose_command(config,upload_receipt=ssd);docker=base[:base.index('compose')]
    def stopped():
        verify_ssd_rollback_locks(descriptors);confirm_stopped()
        require(verify_local_deployment(config,deps,key)==(installed,payload) and read_installed_lock()==(installed,payload)
                and read_upload_lifecycle_inventory()[2]==inventory and read_upload_lifecycle_contract(config,installed)==ssd,
                'NFS capture signed deployment or inventory changed')
        require(append_ledger_read(ledger,'active.json') is None and append_ledger_read(ledger,retired_name)==retired
                and not _nfs_profile_present(ledger/'retirement.pending.json')
                and not _nfs_profile_present(_APPEND_IPC/'generation.json') and not _nfs_profile_present(_APPEND_IPC/'writer.sock'),
                'NFS capture prior writer is not exactly retired')
        selector=['--filter','label=com.docker.compose.project='+project]
        require(not check_output(config,deps,docker+['ps','--quiet','--no-trunc',*selector],timeout=10)
                and not check_output(config,deps,docker+['ps','--all','--quiet','--no-trunc',*selector,'--filter','label=com.docker.compose.service='+_APPEND_ROLE],timeout=10)
                and not check_output(config,deps,docker+['ps','--all','--quiet','--no-trunc','--filter','id='+retired['containerId']],timeout=10),
                'NFS capture requires all signed project containers stopped and the old writer removed')
    stopped()
    first=not _nfs_profile_present(journal)
    previous=qualified_external_compose(config,installed) if first else None
    if first:require(external_binding_has_append(previous) and previous['authority_sha256']==retired['authoritySha256']
                     and not _nfs_profile_present(root/EXTERNAL_NFS_CAPTURE_PROFILE_NAME),'NFS capture old append authority differs')
    preflight=load_signed_module(config,installed,'preflight.py',directory='deploy/linux')
    require(preflight.get('EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL')==EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL
            and callable(preflight.get('_ext_parse_append_profile')) and callable(preflight.get('observe_nfs_capture_capability')),
            'signed native NFS capture proof unavailable')
    profile=root/EXTERNAL_NFS_APPEND_PROFILE_NAME;profile_raw=read_upload_config_bytes(profile,0o600,16384)
    sources=preflight['_ext_parse_append_profile'](profile_raw)
    require(type(sources) is dict and len(sources)==1,'NFS capture requires one immutable approved source')
    source_key=next(iter(sources))
    def observe():
        stopped()
        require(read_upload_config_bytes(profile,0o600,16384)==profile_raw,'NFS capture append profile changed')
        proof=preflight['observe_nfs_capture_capability'](profile,source_key)
        require(proof=={'format':'homecloud-nfs-capture-capability-v1','profileSha256':_nfs_sha(profile_raw),
                       'sourceIdentity':retired['sourceIdentity'],'allocation':'native-fallocate-statx-v1'},
                'NFS capture native proof differs from exact retired source')
        stopped()
        return (canonical(proof)+'\n').encode('ascii')
    wanted=observe();pending=root/EXTERNAL_NFS_CAPTURE_PENDING_NAME
    existing=_nfs_read_optional(pending,4096)
    if existing is None:
        require(first,'NFS capture activation replay lost its pending proof')
        write_private_file(pending,wanted,gid=ROOT_GID)
    require(read_upload_config_bytes(pending,0o600,4096)==wanted,'NFS capture pending capability differs')
    binding=qualified_external_compose(config,installed,capture_enrollment=True)
    require(external_binding_has_append(binding) and binding['ssd']==ssd,'NFS capture projected authority unavailable')
    helper=load_signed_module(config,installed,'recovery_config.py',directory='scripts')
    require_capture_recovery_helper(helper)
    try:
        reference=helper['ordinary_ssd_append_reference_inventory'](binding)['reference']
    except (helper['ConfigError'],TypeError,KeyError) as error:
        raise Refusal('NFS capture signed recovery projection refused before publication') from error
    require(reference.get('nfs_authority_sha256')==binding['authority_sha256']
            and reference.get('nfs_append_sources')==[{'source_key':source_key,'source_identity':retired['sourceIdentity'],'contents':'reference-only'}],
            'NFS capture signed recovery scope differs')
    old=reconstruct_capture_previous_binding(capture_activation_snapshot(root),binding)
    if first:require(old==previous,'NFS capture old signed projection changed')
    stopped()
    receipt=publish_capture_activation(root,old,binding,installed['manifest_sha256'],inventory,retired)
    command=qualified_compose_command(config,binding,upload_receipt=ssd)
    rendered=json.loads(check_output(config,deps,command+['config','--format','json']))
    compat=load_signed_module(config,installed,'update-compatibility.py')
    comparison=normalize_external_compose(compat,rendered,binding)
    edge=qualified_active_site_edge(config)
    baseline=json.loads(check_output(config,deps,base+(['-f',edge['path']] if edge is not None else [])+['config','--format','json']))
    require(comparison==baseline and rendered.get('name')==project,'NFS capture altered signed base project')
    stopped()
    require(qualified_external_compose(config,installed,capture_enrollment=True)==binding
            and read_upload_config_bytes(pending,0o600,4096)==wanted,'NFS capture signed projection changed')
    checked,state=capture_activation_state(capture_activation_snapshot(root),old,binding,installed['manifest_sha256'],inventory,retired,prior=receipt)
    require(state=='complete' and checked==receipt and read_upload_config_bytes(journal,0o600,8192)==(canonical(receipt)+'\n').encode('ascii'),
            'NFS capture publication is not durably verified')
    stopped()
    return binding,receipt


def start_registered_append_writer(config,deps,installed,project,binding):
    require('append_writer' in binding,'no signed NFS append writer plan')
    directory=append_ledger_directory(create=True);journal=directory/'retirement.pending.json'
    # A crash after exact IPC cleanup but before journal retirement is still
    # an owned retirement, not permission to start a new process. Check before
    # even trying Compose up; explicit retirement replay remains the authority.
    require(not _nfs_profile_present(journal),'unfinished writer retirement requires signed replay')
    command=qualified_compose_command(config,binding,upload_receipt=binding['ssd'])
    # Never force-recreate a live or old generation here. Retirement owns
    # Docker remove and exact private socket cleanup. Restart only after proof.
    current=check_output(config,deps,command+['ps','--all','-q',_APPEND_ROLE],timeout=10)
    if current:
        require(HASH.fullmatch(current),'ambiguous NFS append writer selection')
        return register_qualified_append_generation(config,deps,installed,project,binding)
    def transport_absent():
        return not _nfs_profile_present(_APPEND_IPC/'generation.json') and not _nfs_profile_present(_APPEND_IPC/'writer.sock')
    require(transport_absent(),'retired writer transport must be explicitly released before start')
    active=append_ledger_read(directory,'active.json');boot=append_boot_id()
    if active is not None:
        require(active['bootId']!=boot and active['authoritySha256']==binding['authority_sha256'],
                'unexplained active writer generation requires signed retirement')
        # A different kernel boot positively retires the old process generation.
        # Publish that proof before launching any replacement; never infer it
        # from a missing container, elapsed time or deleted socket alone.
        require(append_ledger_publish_retired(directory,active,boot=boot,removed=False,cgroup_absent=False)==dict(active,phase='retired'),
                'previous-boot writer retirement differs')
    require(not _nfs_profile_present(journal) and append_ledger_read(directory,'active.json') is None
            and append_boot_id()==boot and transport_absent()
            and not check_output(config,deps,command+['ps','--all','-q',_APPEND_ROLE],timeout=10),
            'writer launch authority changed')
    check_output(config,deps,command+['up','--detach','--no-build','--pull','never','--no-deps','--wait','--wait-timeout','60',_APPEND_ROLE],timeout=90)
    return register_qualified_append_generation(config,deps,installed,project,binding)

def recover_stopped_nfs_append_writer(deps,*,channel=None,restart=False):
    """Explicit host-only retirement of a deliberately stopped/crashed writer.
    Existing unresolved DB operations are retained for exact owner reconciliation.
    Never stop a running writer in this recovery mode and never delete NAS bytes.
    """
    require(NFS_APPEND_RUNTIME_ENABLED,'NFS append lifecycle is not yet qualified')
    require(os.geteuid()==0 and sys.platform=='linux' and globals().get('__homecloud_ssd_launcher_protocol__')==SSD_LAUNCHER_PROTOCOL,
            'NFS append retirement requires permanent signed Linux launcher')
    config=load_config();channel=configured_channel(config) if channel is None else channel;check_ssd_setup(config,channel)
    descriptors=acquire_operation_locks()
    try:
        verify_ssd_rollback_locks(descriptors);assert_no_foreign_operation()
        require(not journal_exists() and not os.path.lexists(checkpoint_intent()),'finish existing signed maintenance first')
        key=load_public_key();installed,payload=read_installed_lock()
        require(verify_local_deployment(config,deps,key)==(installed,payload),'writer recovery requires installed signed source')
        require_bound_runtime_launcher(config,installed);project,_=verify_recovery_runtime(config,key,signed_updates=True)
        binding=qualified_external_compose(config,installed);require(external_binding_has_append(binding),'no approved NFS append writer')
        directory=append_ledger_directory();journal=directory/'retirement.pending.json'
        active=append_ledger_read(directory,'active.json')
        if active is None:
            require(_nfs_profile_present(journal),'no registered stopped generation to retire')
            prior=json.loads(read_upload_config_bytes(journal,0o600,8192),object_pairs_hook=unique_upload_json)
            active=validate_append_generation_receipt(prior['receipt'])
        command=qualified_compose_command(config,binding,upload_receipt=binding['ssd'])
        observed_stopped=None
        def stopped():
            nonlocal observed_stopped
            verify_ssd_rollback_locks(descriptors)
            require(qualified_external_compose(config,installed)==binding and read_installed_lock()==(installed,payload), 'writer recovery authority changed')
            selected=check_output(config,deps,command+['ps','--all','-q',_APPEND_ROLE],timeout=10)
            if selected:
                current=inspect_qualified_append_writer(config,deps,installed,project,binding,allow_stopped=True)
                require(append_stopped_writer_matches(active,current,explicit_stopped_restart=True)
                        and (observed_stopped is None or observed_stopped==current),
                        'stop the exact writer before explicit retirement')
                observed_stopped=current
            else:require(_nfs_profile_present(journal),'writer disappearance is not an owned retirement')
        stopped()
        retire_qualified_append_generation(config,deps,installed,project,binding,stopped,explicit_stopped_restart=True)
        if restart:
            start_registered_append_writer(config,deps,installed,project,binding)
        print('NFS_APPEND_STOPPED_GENERATION_RETIRED')
    finally:release_operation_locks(descriptors)


def activate_external_nfs_append_libraries(deps,*,channel=None, nas_state=None, held_descriptors=None):
    """Explicit host-only approval; one immutable writable export, stopped stack.
    No arbitrary path or implicit v2 migration. Reconnect repeats same receipt.
    """
    require(NFS_APPEND_RUNTIME_ENABLED,'NFS append lifecycle is not yet qualified')
    require(os.geteuid()==0 and sys.platform=='linux' and globals().get('__homecloud_ssd_launcher_protocol__')==SSD_LAUNCHER_PROTOCOL,
            'NFS append enrollment requires permanent signed Linux launcher')
    config=load_config();channel=configured_channel(config) if channel is None else channel;check_ssd_setup(config,channel)
    require((nas_state is None)==(held_descriptors is None),'NAS operation must borrow and verify its exact locks')
    descriptors=held_descriptors if held_descriptors is not None else acquire_operation_locks()
    try:
        verify_ssd_rollback_locks(descriptors);assert_no_foreign_operation(allow_append_activation=True,**({"nas_state":nas_state} if nas_state is not None else {}))
        require(not journal_exists() and not os.path.lexists(checkpoint_intent()) and (nas_state is not None or not os.path.lexists(BASE_DIR/'inbox'/'request.json'))
                and not os.path.lexists(BASE_DIR/'status'/'archiving.json'),'NFS append requires idle signed updater')
        root=CONFIG_PATH.parent;key=load_public_key();installed,payload=read_installed_lock()
        require(verify_local_deployment(config,deps,key)==(installed,payload),'NFS append signed deployment changed')
        verify_ssd_update_source_protocol(config,installed);require_bound_runtime_launcher(config,installed)
        helper=load_signed_module(config,installed,'update-backup.py');require(helper.get('EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL')==EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL,'signed recovery lacks append reference fence')
        project,_=verify_recovery_runtime(config,key,signed_updates=True);ssd=read_upload_lifecycle_contract(config,installed)
        require(ssd['mode']=='on','NFS append enrollment requires SSD ON')
        require_append_tmpfiles()
        inventory=read_upload_lifecycle_inventory()[2];snapshot=append_activation_snapshot(root)
        base=base_compose_command(config,upload_receipt=ssd);docker=base[:base.index('compose')];listed=check_output(config,deps,docker+['ps','--quiet','--no-trunc','--filter','label=com.docker.compose.project='+project])
        require(not listed,'stop the verified stack before NFS append enrollment')
        journal=root/EXTERNAL_NFS_APPEND_ACTIVATION_NAME;proof={}
        if not _nfs_profile_present(journal):
            old=qualified_external_compose(config,installed,append_qualification=True)
            before=external_authority_sha256(old);old_sha=old['sha256'] if old else None
            require(old_sha==_nfs_sha(snapshot['overlay']),'previous external overlay changed')
            proof['old_overlay']=old_sha
            if old and 'append_writer' in old:
                # Explicit same-profile reactivation must have retired existing
                # local transport already; no activation is allowed to discard it.
                require(not _nfs_profile_present(_APPEND_IPC/'generation.json') and not _nfs_profile_present(_APPEND_IPC/'writer.sock'),
                        'retire previous NFS append writer before remount/reactivation')
        probe=root/EXTERNAL_NFS_PROBE_LOCK;marker=b'homecloud-nfs-probe-v1\n'
        if not _nfs_profile_present(probe):
            require(snapshot['active'] is None and snapshot['nfs'] is None and not _nfs_profile_present(journal),'missing original NFS probe lock')
            write_private_file(probe,marker,gid=ROOT_GID)
        require(read_upload_config_bytes(probe,0o600,128)==marker,'invalid NFS probe lock')
        binding=qualified_external_compose(config,installed,append_qualification=True,append_enrollment=True)
        require(binding is not None and 'append_writer' in binding and binding['ssd']==ssd,'no qualified paired NFS append profile')
        receipt=publish_append_activation(root,binding,installed['manifest_sha256'],inventory,**proof)
        command=qualified_compose_command(config,binding,upload_receipt=ssd)
        rendered=json.loads(check_output(config,deps,command+['config','--format','json']))
        compat=load_signed_module(config,installed,'update-compatibility.py');comparison=normalize_external_compose(compat,rendered,binding)
        baseline=json.loads(check_output(config,deps,base_compose_command(config,upload_receipt=ssd)+['config','--format','json']))
        # Active site edge is also a signed overlay. Compare with same overlay
        # except the already independently verified external projection.
        edge=qualified_active_site_edge(config)
        if edge is not None:
            baseline=json.loads(check_output(config,deps,base_compose_command(config,upload_receipt=ssd)+['-f',edge['path'],'config','--format','json']))
        require(comparison==baseline and rendered.get('name')==project,'NFS append enrollment changed base project')
        require(qualified_external_compose(config,installed,append_qualification=True,append_enrollment=True)==binding
                and read_upload_lifecycle_inventory()[2]==inventory and verify_local_deployment(config,deps,key)==(installed,payload)
                and read_installed_lock()==(installed,payload),'NFS append enrollment authority changed')
        final,state=append_activation_state(append_activation_snapshot(root),binding,installed['manifest_sha256'],inventory,prior=receipt)
        require(state=='complete' and final==receipt and read_upload_config_bytes(journal,0o600,8192)==(canonical(receipt)+'\n').encode('ascii'),'NFS append activation not durable')
        journal.unlink();fsync_dir(root)
        require(qualified_external_compose(config,installed)==binding,'NFS append final configuration differs')
        if nas_state is not None:
            nas_enable_before_start(config,installed,nas_state)
            nas_release_inhibitor_for_start(nas_state)
        start_registered_append_writer(config,deps,installed,project,binding)
        roles=[r for r in rendered['services'] if r!=_APPEND_ROLE]
        check_output(config,deps,command+['up','--detach','--no-build','--pull','never','--force-recreate','--wait','--wait-timeout','180',*roles],timeout=240)
        qualify_upload_runtime(config,deps,installed,project,expected_receipt=ssd)
        print('EXTERNAL_NFS_APPEND_COMPOSE_READY')
    finally:
        if held_descriptors is None:release_operation_locks(descriptors)


def activate_external_libraries(deps, *, channel=None):
    """Apply or resume enrollment on a deliberately stopped signed stack."""
    require(os.geteuid() == 0 and sys.platform == 'linux', 'external enrollment requires root Linux host')
    require(globals().get('__homecloud_ssd_launcher_protocol__') == SSD_LAUNCHER_PROTOCOL,
            'external enrollment requires the permanent signed SSD launcher')
    config = load_config()
    check_ssd_setup(config, configured_channel(config) if channel is None else channel)
    ready = ('EXTERNAL_LIBRARIES_TEST_COMPOSE_READY' if channel == 'test'
             else 'EXTERNAL_LIBRARIES_COMPOSE_READY')
    descriptors = acquire_operation_locks()
    try:
        verify_ssd_rollback_locks(descriptors)
        assert_no_foreign_operation()
        require(not journal_exists() and not os.path.lexists(checkpoint_intent())
                and not os.path.lexists(BASE_DIR / 'inbox' / 'request.json'),
                'external enrollment requires an idle signed updater')
        root = CONFIG_PATH.parent
        require(not _nfs_profile_present(root / EXTERNAL_NFS_PROFILE_NAME),
                'local enrollment cannot change active NFS approval')
        approved = root / EXTERNAL_PROFILE_NAME
        overlay = root / EXTERNAL_OVERLAY_NAME
        pending = root / EXTERNAL_PENDING_NAME
        key = load_public_key()
        installed, installed_payload = read_installed_lock()
        deployment, payload = verify_local_deployment(config, deps, key)
        require(deployment == installed and payload == installed_payload,
                'signed generation differs from installed lock')
        verify_ssd_update_source_protocol(config, deployment)
        require_external_checkpoint_helper(load_signed_module(config, deployment, 'update-backup.py'))
        require_bound_runtime_launcher(config, deployment)
        project, _ = verify_recovery_runtime(config, key, signed_updates=True)
        ssd = read_upload_lifecycle_contract(config, deployment)
        raw = read_upload_config_bytes(pending, 0o600, 16384)
        if os.path.lexists(approved):
            require(read_upload_config_bytes(approved, 0o600, 16384) == raw,
                    'pending external profile differs from the active approval')
        else:
            require(not os.path.lexists(overlay), 'external overlay lacks an active approval')
        binding = qualified_external_compose(config, deployment, enrollment=True)
        require(binding is not None and binding['ssd'] == ssd,
                'no qualified pending external library profile')
        configured = os.path.lexists(approved) and os.path.lexists(overlay)
        docker = ['docker', '--config', config['docker_config'],
                  '--host', 'unix:///var/run/docker.sock']
        listed = check_output(config, deps, docker + [
            'ps', '--quiet', '--no-trunc', '--filter', 'label=com.docker.compose.project=' + project,
        ])
        if listed:
            require(configured, 'stop the verified stack before external enrollment')
            require(qualified_external_compose(config, deployment) == binding,
                    'stop the verified stack before refreshing its external binds')
            qualify_upload_runtime(config, deps, installed, project, expected_receipt=ssd)
            print(ready)
            return

        # No running project service is interrupted. The immutable approval is
        # written first, then its derivation. A retry can complete either write
        # from the same independently validated pending profile.
        require(read_upload_config_bytes(pending, 0o600, 16384) == raw
                and qualified_external_compose(config, deployment, enrollment=True) == binding,
                'external enrollment authority changed')
        if not os.path.lexists(approved):
            write_private_file(approved, raw, gid=ROOT_GID)
        write_private_file(overlay, binding['payload'], gid=ROOT_GID)
        require(qualified_external_compose(config, deployment) == binding,
                'external enrollment differs from published configuration')
        rendered = render_release(config, deps, upload_receipt=ssd)
        compatibility = load_signed_module(config, deployment, 'update-compatibility.py')
        comparison = normalize_external_compose(compatibility, rendered, binding)
        ssd_raw = read_upload_config_bytes(Path(ssd['override']), 0o600, 16384)
        compatibility['without_qualified_upload'](
            comparison, json.loads(ssd_raw, object_pairs_hook=unique_upload_json)['services']['backend'])
        baseline = json.loads(check_output(config, deps, qualified_compose_command(
            config, None, 'config', '--format', 'json',upload_receipt=ssd)))
        roles = {'db', 'backend', 'frontend', 'ingress'}
        require(comparison == baseline and rendered.get('name') == project
                and set(rendered['services']) in (roles, roles | {'preview-worker'}),
                'external enrollment changed signed project identity')
        for role, expected in zip(('backend', 'frontend'), lock_image_refs(installed)):
            require(rendered['services'][role]['image'] == expected,
                    'external enrollment changed signed runtime image')
        # All service labels must bind the same qualified ordered file list.
        check_output(config, deps, compose_command(config, 'up', '--detach',
                     '--no-build', '--pull', 'never', '--force-recreate', '--wait',
                     '--wait-timeout', '180', upload_receipt=ssd), timeout=240)
        qualify_upload_runtime(config, deps, installed, project, expected_receipt=ssd)
        print(ready)
    finally:
        release_operation_locks(descriptors)


def activate_external_nfs_libraries(deps, *, channel=None, nas_state=None, held_descriptors=None):
    """Approve an append-only NFS v2 profile on a deliberately stopped stack."""
    require(os.geteuid() == 0 and sys.platform == 'linux', 'NFS enrollment requires root Linux host')
    require(globals().get('__homecloud_ssd_launcher_protocol__') == SSD_LAUNCHER_PROTOCOL,
            'NFS enrollment requires the permanent signed SSD launcher')
    config = load_config()
    channel = configured_channel(config) if channel is None else channel
    check_ssd_setup(config, channel)
    ready = ('EXTERNAL_NFS_LIBRARIES_TEST_COMPOSE_READY' if channel == 'test'
             else 'EXTERNAL_NFS_LIBRARIES_COMPOSE_READY')
    require((nas_state is None)==(held_descriptors is None),'NAS operation must borrow and verify its exact locks')
    descriptors = held_descriptors if held_descriptors is not None else acquire_operation_locks()
    try:
        verify_ssd_rollback_locks(descriptors)
        assert_no_foreign_operation(allow_nfs_activation=True,**({"nas_state":nas_state} if nas_state is not None else {}))
        require(not journal_exists() and not os.path.lexists(checkpoint_intent())
                and (nas_state is not None or not os.path.lexists(BASE_DIR / 'inbox' / 'request.json'))
                and not os.path.lexists(BASE_DIR / 'status' / 'archiving.json'),
                'NFS enrollment requires an idle signed updater')
        status = BASE_DIR / 'status' / 'current.json'
        if os.path.lexists(status):
            require(read_json_root(status, 0o640, GID, 4096).get('status') in ('INSTALLED', 'STOP'),
                    'unfinished update receipt prevents NFS enrollment')
        root = CONFIG_PATH.parent
        key = load_public_key()
        installed, installed_payload = read_installed_lock()
        deployment, payload = verify_local_deployment(config, deps, key)
        require(deployment == installed and payload == installed_payload,
                'signed generation differs from installed lock')
        verify_ssd_update_source_protocol(config, deployment)
        require_external_checkpoint_helper(load_signed_module(config, deployment, 'update-backup.py'),
                                           nfs=True)
        preflight = load_signed_module(config, deployment, 'preflight.py', directory='deploy/linux')
        parse = preflight.get('_ext_parse_nfs_profile')
        require(preflight.get('EXTERNAL_NFS_PROFILE_PROTOCOL') == EXTERNAL_NFS_PROFILE_PROTOCOL
                and callable(parse), 'signed generation lacks NFS enrollment capability')
        require_bound_runtime_launcher(config, deployment)
        project, _ = verify_recovery_runtime(config, key, signed_updates=True)
        ssd = read_upload_lifecycle_contract(config, deployment)
        require(ssd['mode'] == 'on', 'NFS enrollment requires SSD ON')
        inventory_raw = read_upload_lifecycle_inventory()[2]
        snapshot = _nfs_activation_snapshot(root)
        prior, _ = _read_nfs_activation_journal(root)
        docker = ['docker', '--config', config['docker_config'],
                  '--host', 'unix:///var/run/docker.sock']
        listed = check_output(config, deps, docker + [
            'ps', '--quiet', '--no-trunc', '--filter', 'label=com.docker.compose.project=' + project,
        ])
        if listed:
            require(prior is None and snapshot['active'] is not None
                    and snapshot['active'] == snapshot['pending'] and snapshot['overlay'] is not None,
                    'stop the verified stack before NFS enrollment')
            binding = qualified_external_compose(config, deployment)
            require(external_binding_has_nfs(binding) and binding['ssd'] == ssd,
                    'stop the verified stack before refreshing its NFS binds')
            qualify_upload_runtime(config, deps, installed, project, expected_receipt=ssd)
            print(ready)
            return

        proof = {}
        if prior is None:
            validate_nfs_profile_append(snapshot['active'], snapshot['pending'], parse)
            old_binding = qualified_external_compose(config, deployment)
            old_sha = old_binding['sha256'] if old_binding is not None else None
            require(old_sha == _nfs_sha(snapshot['overlay']),
                    'NFS enrollment previous overlay identity changed')
            proof['expected_old_overlay_sha256'] = old_sha
        else:
            validate_nfs_profile_append(_nfs_activation_old_profile(prior), snapshot['pending'], parse)

        probe_lock = root / EXTERNAL_NFS_PROBE_LOCK
        marker = b'homecloud-nfs-probe-v1\n'
        if not _nfs_profile_present(probe_lock):
            require(snapshot['active'] is None and prior is None,
                    'active NFS approval lacks its original probe lock')
            write_private_file(probe_lock, marker, gid=ROOT_GID)
        require(read_upload_config_bytes(probe_lock, 0o600, 128) == marker,
                'invalid NFS probe lock marker')
        binding = qualified_external_compose(config, deployment, nfs_enrollment=True)
        require(external_binding_has_nfs(binding) and binding['ssd'] == ssd,
                'no qualified pending NFS profile')
        receipt = publish_nfs_activation_authority(
            root, binding, installed['manifest_sha256'], inventory_raw, ssd, parse, **proof)
        rendered = json.loads(check_output(config, deps, qualified_compose_command(
            config, binding, 'config', '--format', 'json', upload_receipt=ssd)))
        compatibility = load_signed_module(config, deployment, 'update-compatibility.py')
        comparison = normalize_external_compose(compatibility, rendered, binding)
        ssd_raw = read_upload_config_bytes(Path(ssd['override']), 0o600, 16384)
        compatibility['without_qualified_upload'](
            comparison, json.loads(ssd_raw, object_pairs_hook=unique_upload_json)['services']['backend'])
        baseline = json.loads(check_output(config, deps, base_compose_command(
            config, upload_receipt=ssd) + ['config', '--format', 'json']))
        edge=qualified_active_site_edge(config)
        if edge is not None:
            baseline=json.loads(check_output(config,deps,base_compose_command(config,upload_receipt=ssd)+['-f',edge['path'],'config','--format','json']))
        roles = {'db', 'backend', 'frontend', 'ingress'}
        require(comparison == baseline and rendered.get('name') == project
                and set(rendered['services']) in (roles, roles | {'preview-worker'}),
                'NFS enrollment changed signed project identity')
        for role, expected in zip(('backend', 'frontend'), lock_image_refs(installed)):
            require(rendered['services'][role]['image'] == expected,
                    'NFS enrollment changed signed runtime image')

        require(qualified_external_compose(config, deployment, nfs_enrollment=True) == binding
                and read_upload_lifecycle_inventory()[2] == inventory_raw
                and read_upload_lifecycle_contract(config, deployment) == ssd
                and read_installed_lock() == (installed, installed_payload)
                and verify_local_deployment(config, deps, key) == (deployment, payload),
                'NFS enrollment authority changed during Compose verification')
        observed, _ = _read_nfs_activation_journal(root)
        final, state = _nfs_activation_state(_nfs_activation_snapshot(root), binding,
            installed['manifest_sha256'], inventory_raw, ssd, parse, prior=receipt)
        require(observed == receipt == final and state == 'complete',
                'NFS activation authority incomplete')
        (root / EXTERNAL_NFS_ACTIVATION_NAME).unlink()
        fsync_dir(root)
        require(qualified_external_compose(config, deployment) == binding,
                'NFS enrollment differs from published configuration')
        if nas_state is not None:
            nas_enable_before_start(config,installed,nas_state)
            nas_release_inhibitor_for_start(nas_state)
        check_output(config, deps, qualified_compose_command(config, binding, 'up', '--detach',
                     '--no-build', '--pull', 'never', '--force-recreate', '--wait',
                     '--wait-timeout', '180', upload_receipt=ssd), timeout=240)
        qualify_upload_runtime(config, deps, installed, project, expected_receipt=ssd)
        print(ready)
    finally:
        if held_descriptors is None:release_operation_locks(descriptors)


def nas_context(config, deps, installed, payload, project):
    require(verify_local_deployment(config,deps,load_public_key())==(installed,payload)
            and read_installed_lock()==(installed,payload),'NAS installed authority changed')
    ssd= require_qualified_ssd_update_source(config,deps,installed,installed,project)
    preflight=load_signed_module(config,installed,'preflight.py',directory='deploy/linux')
    require(all(callable(preflight.get(name)) for name in ('parse_nas_enrollment_request',
       'parse_nas_enrollment_policy','authorize_nas_enrollment_probe','nas_enrollment_precheck',
       'nas_enrollment_units','observe_nas_enrollment','nas_enrollment_receipt',
       'nas_enrollment_mount_identity','nas_enrollment_partial_mount_identity','nas_enrollment_empty_mounts')),'signed NAS enrollment capability unavailable')
    return preflight,ssd


def nas_host_mount_identity(preflight,request):
    table=Path('/proc/1/mountinfo').read_text(encoding='utf-8',errors='surrogateescape')
    return preflight['nas_enrollment_mount_identity'](request,table)


def nas_observe_physical(preflight,request,authorities):
    """The systemd worker has a new private mount namespace per invocation.
    Local IDs authorize the bounded child only; PID1 IDs bind the durable
    receipt across probe, activate and cancel. Both views must agree on the
    exact export root, device and separate mount pair in each namespace.
    """
    host_root,host_mounts=nas_host_mount_identity(preflight,request)
    profile,local_mounts=preflight['observe_nas_enrollment'](request,local_raw=authorities['local'],nfs_raw=authorities['nfs'],append_raw=authorities['append'])
    require(len(local_mounts)==len(host_mounts) and all(all(local[field]==host[field] for field in ('devMajor','devMinor')) for local,host in zip(local_mounts,host_mounts)),
            'NAS service mount namespace differs from host devices')
    parse=preflight['_ext_parse_append_profile' if request['mode']=='append-only' else '_ext_parse_nfs_profile']
    require(parse(profile)[request['sourceKey']]['filesystemRoot']==host_root
            and nas_host_mount_identity(preflight,request)==(host_root,host_mounts),
            'NAS host mount changed during bounded observation')
    return profile,host_mounts


def nas_observe(preflight, request, authorities):
    root=CONFIG_PATH.parent;probe=root/EXTERNAL_NFS_PROBE_LOCK;marker=b'homecloud-nfs-probe-v1\n'
    if not _nfs_profile_present(probe):
        require(authorities['nfs'] is None and authorities['append'] is None,'original NAS probe lock missing')
        write_private_file(probe,marker,gid=ROOT_GID)
    require(read_upload_config_bytes(probe,0o600,128)==marker,'invalid NAS probe lock')
    return nas_observe_physical(preflight,request,authorities)


def nas_receipt(preflight,request,installed,policy,authorities,profile,mounts):
    return preflight['nas_enrollment_receipt'](request,manifest_sha256=installed['manifest_sha256'],
        policy_sha256=_nfs_sha(policy),authorities={name:_nfs_sha(value) for name,value in authorities.items()},
        profile_sha256=_nfs_sha(profile),mount_ids=mounts)


def nas_remove_state(state):
    require(nas_read_state()==state,'NAS journal changed before retirement')
    path=nas_pending_state();path.unlink();fsync_dir(path.parent)


def nas_terminal_state(state, outcome, reason=None):
    require(nas_read_state()==state and outcome in ('connected','failed'),'invalid NAS terminal state')
    finished=dict(state,phase='finished',outcome=outcome,reason=reason)
    nas_write_state(finished)
    return finished


def nas_deliver_terminal(state,allowed):
    require(nas_read_state()==state and state.get('phase')=='finished','NAS terminal receipt changed')
    original=state['request'];visible=original if original.get('server') in allowed else None
    if not allowed:
        publish_nas_status('disabled',allowed,reason='POLICY_DISABLED')
    elif state['outcome']=='connected' and visible is None:
        # Revoked enrollment policy does not undo an already committed active
        # storage profile; don't emit an unusable connected receipt with no key.
        publish_nas_status('idle',allowed)
    else:
        publish_nas_status(state['outcome'],allowed,visible,receipt=state['receiptSha256'] if state['outcome']=='connected' else None,reason=state.get('reason'))
    nas_remove_state(state)


def nas_ensure_pending_available(authorities):
    root=CONFIG_PATH.parent
    for name,kind in ((EXTERNAL_PENDING_NAME,'local'),(EXTERNAL_NFS_PENDING_NAME,'nfs'),(EXTERNAL_NFS_APPEND_PENDING_NAME,'append')):
        raw=_nfs_read_optional(root/name,16384)
        require(raw is None or raw==authorities[kind],'existing independent operator proposal prevents NAS enrollment')


def nas_probe_job(config,deps,descriptors,installed,payload,project,preflight,policy,allowed,request,raw,identity):
    require(nas_read_state() is None,'previous NAS proposal requires confirmation or cancellation')
    preflight['authorize_nas_enrollment_probe'](request,allowed)
    authorities=nas_authorities();nas_ensure_pending_available(authorities)
    if request['mode']=='append-only':
        try:require_append_tmpfiles();nas_verify_append_ipc()
        except (Refusal,OSError,ValueError):
            publish_nas_status('failed',allowed,request,reason='NAS_PREPARATION_REQUIRED');consume_nas_inbox(raw,identity);return
    preflight['nas_enrollment_precheck'](request,local_raw=authorities['local'],nfs_raw=authorities['nfs'],append_raw=authorities['append'])
    state={'format':'homecloud-nas-private-v1','phase':'probing','request':request,
           'manifestSha256':installed['manifest_sha256'],'policySha256':_nfs_sha(policy),
           'authorities':{name:_nfs_sha(value) for name,value in authorities.items()},
           'profileHex':None,'mountIds':None,'receiptSha256':None,'claimedFresh':False,
           'ownedMounts':[None]* (2 if request['mode']=='append-only' else 1)}
    nas_write_state(state);publish_nas_status('probing',allowed,request);consume_nas_inbox(raw,identity)
    def confirm_state():
        verify_ssd_rollback_locks(descriptors)
        require(nas_read_state()==state and read_nas_policy(preflight)==(policy,allowed)
                and read_installed_lock()==(installed,payload) and nas_authorities()==authorities,
                'NAS probe authority changed')
    claimed=False;stage_complete=False
    def claim_fresh():
        nonlocal claimed
        confirm_state();state['claimedFresh']=True;nas_write_state(state);claimed=True
    def record_mounts(mounts):
        confirm_state();previous=state['ownedMounts']
        require(type(mounts) is list and len(mounts)==len(previous) and all(old is None or old==new for old,new in zip(previous,mounts)),
                'NAS stage mount identity changed')
        state['ownedMounts']=mounts;nas_write_state(state)
    try:
        nas_stage_mounts(preflight,request,confirm_state,claim_fresh,record_mounts)
        stage_complete=True
        if request['mode']=='append-only':
            # PID1 creates bind,ro via bind then readonly remount. The
            # initial RW bind propagates into this already-running service
            # namespace, but the per-mount RO remount does not. Do not observe
            # or relax the local readonly fence here. Persist exact ownership
            # and let the next stock archive invocation inherit the final RO
            # projection in its fresh mount namespace.
            confirm_state()
            require(state['claimedFresh'] is True and len(state['ownedMounts'])==2
                    and all(item is not None for item in state['ownedMounts']),
                    'NAS append staged mount ownership incomplete')
            nas_write_state(dict(state,phase='mounted'))
            return
        profile,mounts=nas_observe(preflight,request,authorities)
        confirm_state();require(mounts==state['ownedMounts'],'NAS observed mount was not claimed by this operation')
        require(verify_local_deployment(config,deps,load_public_key())==(installed,payload),'NAS source generation changed')
        receipt=nas_receipt(preflight,request,installed,policy,authorities,profile,mounts)
        verified=dict(state,phase='verified',profileHex=profile.hex(),mountIds=mounts,receiptSha256=receipt)
        nas_write_state(verified);publish_nas_status('verified',allowed,request,receipt=receipt)
    except (Refusal,OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError):
        try:
            confirm_state()
            if claimed:nas_cleanup_unverified_mounts(preflight,request,state['ownedMounts'])
            finished=nas_terminal_state(state,'failed','IDENTITY_MISMATCH' if stage_complete else 'MOUNT_FAILED')
            nas_deliver_terminal(finished,allowed)
        except (Refusal,OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError):
            # Never guess after a lost reply. Exact root evidence remains for
            # recovery if stopping the owned mount or proving underlay failed.
            publish_nas_status('manual-recovery-required',allowed,request,reason='RECOVERY_REQUIRED')
        raise


def nas_exclusive_private_file(path, payload, *, operation=None):
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
    with os.fdopen(fd,'wb') as stream:
        os.fchown(stream.fileno(),ROOT_UID,ROOT_GID);os.fchmod(stream.fileno(),0o600)
        if operation is not None:
            require(type(operation) is str and HASH.fullmatch(operation),'invalid NAS marker operation identity')
            os.setxattr(stream.fileno(),'user.homecloud.update-operation',operation.encode('ascii'))
        stream.write(payload);stream.flush();os.fsync(stream.fileno());info=os.fstat(stream.fileno())
    fsync_dir(path.parent)
    return [info.st_dev,info.st_ino]


def nas_activation_marker(state):
    return (canonical({'format':'homecloud-nas-activation-v1','receiptSha256':state['receiptSha256']})+'\n').encode('ascii')


def nas_verify_fence_file(path,payload,identity,*,operation=None):
    require(type(identity) is list and len(identity)==2 and all(type(value) is int for value in identity),
            'NAS fence identity missing')
    content=(read_upload_config_bytes(path,0o600,128,checkpoint_operation=operation) if operation is not None
             else read_upload_config_bytes(path,0o600,1024))
    require(content==payload,'NAS fence content changed')
    info=path.lstat();require([info.st_dev,info.st_ino]==identity,'NAS fence inode changed')


def nas_verify_activation_fence(state):
    root=CONFIG_PATH.parent/'maintenance';marker=root/'maintenance.inhibit'
    nas_verify_fence_file(nas_pending_activation(),nas_activation_marker(state),state.get('activationIdentity'))
    if state['phase']=='activating':
        nas_verify_fence_file(marker,b'homecloud-maintenance-v1\n',state.get('inhibitorIdentity'),operation=state['receiptSha256'])
    else:
        require(state['phase'] in ('starting','committing') and not _nfs_profile_present(marker),
                'NAS startup inhibitor remains or belongs to another operation')


def nas_enable_before_start(config,installed,state):
    require(nas_read_state()==state,'NAS persistent mount handoff journal changed')
    nas_verify_activation_fence(state)
    preflight=load_signed_module(config,installed,'preflight.py',directory='deploy/linux')
    original=state['request']
    active_path=CONFIG_PATH.parent/(EXTERNAL_NFS_APPEND_PROFILE_NAME if original['mode']=='append-only' else EXTERNAL_NFS_PROFILE_NAME)
    require(read_upload_config_bytes(active_path,0o600,16384).hex()==state['profileHex'],'NAS committed active profile differs')
    binding=qualified_external_compose(config,installed);require(binding is not None,'NAS committed overlay missing')
    state.update(committedAuthoritySha256=binding['authority_sha256'],committedOverlaySha256=binding['sha256']);nas_write_state(state)
    require(nas_host_mount_identity(preflight,original)[1]==state['mountIds'],'NAS mount changed before enabling')
    nas_enable_mounts(preflight,original)
    require(nas_host_mount_identity(preflight,original)[1]==state['mountIds'],'NAS mount changed while enabling')


def nas_release_inhibitor_for_start(state):
    """After exact profile commit, permit the existing unmodified startup gate.
    The separate NAS intent, both operation locks and closed public edge still
    fence all other host work until the new signed app is healthy.
    """
    require(state.get('phase')=='activating' and nas_read_state()==state,'NAS startup handoff journal changed')
    nas_verify_activation_fence(state)
    starting=dict(state,phase='starting');nas_write_state(starting)
    state.clear();state.update(starting);nas_complete_inhibitor_handoff(state)



def nas_complete_inhibitor_handoff(state):
    require(state.get('phase')=='starting' and nas_read_state()==state,'NAS startup handoff receipt changed')
    nas_verify_fence_file(nas_pending_activation(),nas_activation_marker(state),state['activationIdentity'])
    marker=CONFIG_PATH.parent/'maintenance'/'maintenance.inhibit'
    if _nfs_profile_present(marker):
        nas_verify_fence_file(marker,b'homecloud-maintenance-v1\n',state['inhibitorIdentity'],operation=state['receiptSha256'])
        marker.unlink();fsync_dir(marker.parent)
    nas_verify_activation_fence(state)

def nas_marker_stage(state,kind):
    request_id=state['request']['requestId']
    require(type(request_id) is str and _APPEND_UUID.fullmatch(request_id),'invalid NAS marker stage identity')
    require(kind in ('activation','inhibitor'),'unknown NAS marker stage')
    return nas_private_directory()/(request_id+'.'+kind+'.stage')


def nas_stage_file_identity(path,payload,*,operation=None):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK)
    with os.fdopen(fd,'rb') as stream:
        info=os.fstat(stream.fileno());visible=path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid==ROOT_UID and info.st_gid==ROOT_GID
                and stat.S_IMODE(info.st_mode)==0o600 and info.st_nlink in (1,2)
                and os.path.samestat(info,visible) and stream.read(1025)==payload,
                'NAS marker staging authority changed')
        attrs=os.listxattr(stream.fileno())
        if operation is None:require(not attrs,'unexpected NAS staged marker attributes')
        else:require(attrs==['user.homecloud.update-operation'] and os.getxattr(stream.fileno(),attrs[0])==operation.encode('ascii'),'NAS staged marker operation differs')
        require(os.path.samestat(os.fstat(stream.fileno()),path.lstat()),'NAS marker staging path changed')
        return [info.st_dev,info.st_ino],info.st_nlink


def nas_prepare_marker_stage(state,kind,payload):
    path=nas_marker_stage(state,kind);operation=state['receiptSha256'] if kind=='inhibitor' else None
    if not _nfs_profile_present(path):nas_exclusive_private_file(path,payload,operation=operation)
    identity,links=nas_stage_file_identity(path,payload,operation=operation)
    require(links==1,'NAS marker stage already published')
    return identity


def nas_publish_marker_stage(state,kind,path,payload,identity):
    require(nas_read_state()==state,'NAS marker publication journal changed')
    stage=nas_marker_stage(state,kind);operation=state['receiptSha256'] if kind=='inhibitor' else None
    if not _nfs_profile_present(path):
        require(nas_stage_file_identity(stage,payload,operation=operation)==(identity,1),'NAS marker before publication differs')
        os.link(stage,path,follow_symlinks=False);fsync_dir(path.parent)
    observed,links=nas_stage_file_identity(path,payload,operation=operation)
    require(observed==identity,'NAS activation marker belongs to another operation')
    if _nfs_profile_present(stage):
        require(links==2 and nas_stage_file_identity(stage,payload,operation=operation)==(identity,2),'NAS staged marker publication ambiguous')
        stage.unlink();fsync_dir(stage.parent)
    nas_verify_fence_file(path,payload,identity,operation=operation)


def nas_finish_marker_publication(state):
    require(state.get('phase')=='activating' and nas_read_state()==state,'NAS marker publication requires exact activation journal')
    root=CONFIG_PATH.parent/'maintenance'
    nas_publish_marker_stage(state,'activation',nas_pending_activation(),nas_activation_marker(state),state['activationIdentity'])
    nas_publish_marker_stage(state,'inhibitor',root/'maintenance.inhibit',b'homecloud-maintenance-v1\n',state['inhibitorIdentity'])
    nas_verify_activation_fence(state)


def nas_begin_activation(state):
    root=CONFIG_PATH.parent/'maintenance'
    previous=nas_read_state()
    require(type(previous) is dict and previous.get('phase')=='verified' and {k:v for k,v in state.items() if k!='pendingBeforeHex'}==previous,'NAS activation proposal changed')
    require(not _nfs_profile_present(nas_pending_activation()) and not _nfs_profile_present(root/'maintenance.inhibit'),'NAS activation fence already exists')
    activating=dict(state,phase='activating')
    # Persist both exact inode identities BEFORE making either marker visible.
    # An interrupted hard-link publication is recoverable, never an excuse to
    # adopt a generic inhibitor from another operation.
    activating['activationIdentity']=nas_prepare_marker_stage(activating,'activation',nas_activation_marker(activating))
    activating['inhibitorIdentity']=nas_prepare_marker_stage(activating,'inhibitor',b'homecloud-maintenance-v1\n')
    nas_write_state(activating);nas_finish_marker_publication(activating)
    return activating


def nas_retire_activation(state):
    require(nas_read_state()==state,'NAS activation journal changed')
    nas_verify_activation_fence(state)
    require(state.get('phase')=='committing','NAS activation cannot retire before readiness')
    finished=nas_terminal_state(state,'connected')
    marker=nas_pending_activation();marker.unlink();fsync_dir(marker.parent)
    return finished


def nas_activate_job(config,deps,descriptors,installed,payload,project,preflight,ssd,policy,allowed,request,state,raw,identity):
    original=nas_match_confirmation(preflight,request,state)
    preflight['authorize_nas_enrollment_probe'](original,allowed)
    if original['mode']=='append-only':require_append_tmpfiles();nas_verify_append_ipc()
    authorities=nas_authorities();nas_ensure_pending_available(authorities)
    # Approval is not merely a hash from the API: re-open the exact same
    # marker and file handles, check current signed generation and root policy.
    profile,mounts=nas_observe(preflight,original,authorities)
    require(nas_receipt(preflight,original,installed,policy,authorities,profile,mounts)==state['receiptSha256']
            and state['manifestSha256']==installed['manifest_sha256'] and state['policySha256']==_nfs_sha(policy)
            and state['authorities']=={name:_nfs_sha(value) for name,value in authorities.items()}
            and state['profileHex']==profile.hex() and state['mountIds']==mounts,'NAS verified receipt changed')
    require(qualified_active_site_edge(config,deps=deps) is not None,'NAS online enrollment requires the signed site edge')
    old_binding=qualified_external_compose(config,installed)
    require(not external_binding_has_append(old_binding),'existing append writer requires its own enrollment procedure')
    verify_ssd_rollback_locks(descriptors);assert_no_foreign_operation(nas_state=state)
    command=qualified_compose_command(config,old_binding,upload_receipt=ssd)
    rendered=json.loads(check_output(config,deps,command+['config','--format','json']))
    roles=set(rendered['services']);require(roles in ({'db','backend','frontend','ingress'},{'db','backend','frontend','ingress','preview-worker'}),'unexpected NAS source roles')
    factory, confirm_runtime=bind_ssd_drain_session(config,deps,installed,project,ssd)
    publish_nas_status('activating',allowed,original,receipt=state['receiptSha256']);consume_nas_inbox(raw,identity)
    activating=None;stop_started=False
    try:
        # Do not stop or publish pending profiles if active writes fail to drain.
        with ssd_update_drain(factory,confirm_runtime) as confirm_handoff:
            confirm_handoff()
            pending_path=CONFIG_PATH.parent/(EXTERNAL_NFS_APPEND_PENDING_NAME if original['mode']=='append-only' else EXTERNAL_NFS_PENDING_NAME)
            previous_pending=_nfs_read_optional(pending_path,16384)
            activation_state=dict(state,pendingBeforeHex=None if previous_pending is None else previous_pending.hex())
            activating=nas_begin_activation(activation_state)
            require(close_active_site_edge(config,deps,lock_fds=descriptors),'NAS edge close did not succeed')
            confirm_handoff()
            require(read_nas_policy(preflight)==(policy,allowed) and nas_authorities()==authorities
                    and nas_read_state()==activating,'NAS enrollment authority changed before stop')
            nas_verify_activation_fence(activating)
            stop_started=True
            # The DB session stays locked while all application writers stop.
            # PostgreSQL itself stops only after the drain transport releases.
            check_output(config,deps,command+['stop','--timeout','30',*sorted(roles-{'db'})],timeout=150)
        check_output(config,deps,command+['stop','--timeout','30','db'],timeout=60)
        require(read_nas_policy(preflight)==(policy,allowed) and nas_authorities()==authorities
                and nas_read_state()==activating,'NAS enrollment authority changed before profile publication')
        nas_verify_activation_fence(activating)
        require(nas_observe(preflight,original,authorities)==(profile,mounts),'NAS mount changed under stopped application')
        nas_ensure_pending_available(authorities)
        pending=CONFIG_PATH.parent/(EXTERNAL_NFS_APPEND_PENDING_NAME if original['mode']=='append-only' else EXTERNAL_NFS_PENDING_NAME)
        write_private_file(pending,profile,gid=ROOT_GID)
        activate=(activate_external_nfs_append_libraries if original['mode']=='append-only' else activate_external_nfs_libraries)
        activate(deps,channel=active_channel(config),nas_state=activating,held_descriptors=descriptors)
        require(read_upload_config_bytes(CONFIG_PATH.parent/(EXTERNAL_NFS_APPEND_PROFILE_NAME if original['mode']=='append-only' else EXTERNAL_NFS_PROFILE_NAME),0o600,16384)==profile,
                'NAS activation did not publish the exact verified profile')
        require(activating.get('phase')=='starting' and nas_read_state()==activating,'NAS startup handoff was not performed')
        committing=dict(activating,phase='committing');nas_write_state(committing)
        require(open_active_site_edge(config,deps,descriptors,nas_state=committing),'NAS application readiness not confirmed')
        finished=nas_retire_activation(committing)
        nas_deliver_terminal(finished,allowed)
    except (Refusal,OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError):
        if activating is None and not stop_started and nas_read_state()==state:
            # Drain could not start: exact proposal remains valid, no writer or
            # mount has been changed. Retry requires another explicit click.
            publish_nas_status('verified',allowed,original,receipt=state['receiptSha256'],reason='UPLOADS_BUSY')
        else:
            publish_nas_status('manual-recovery-required',allowed,original,reason='RECOVERY_REQUIRED')
        raise


def nas_match_confirmation(preflight,request,state):
    require(type(state) is dict and state.get('format')=='homecloud-nas-private-v1' and state.get('phase')=='verified'
            and state.get('receiptSha256')==request['receiptSha256'] and state['request']['requestId']==request['requestId'],
            'NAS receipt is stale or no verified operation exists')
    original=preflight['parse_nas_enrollment_request'](canonical(state['request']).encode('ascii'))
    require(original['action']=='probe','invalid NAS recorded probe')
    return original


def nas_cancel_job(preflight,allowed,request,state,raw,identity):
    original=nas_match_confirmation(preflight,request,state)
    require({name:_nfs_sha(value) for name,value in nas_authorities().items()}==state['authorities'],
            'NAS active authorities changed before cancellation')
    cancelling=dict(state,phase='cancelling');nas_write_state(cancelling)
    publish_nas_status('activating',allowed,original,receipt=state['receiptSha256']);consume_nas_inbox(raw,identity)
    try:
        nas_release_staged_mounts(preflight,original,state['mountIds'])
        finished=nas_terminal_state(cancelling,'failed','CANCELLED');nas_deliver_terminal(finished,allowed)
    except (Refusal,OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError):
        publish_nas_status('manual-recovery-required',allowed,original,reason='RECOVERY_REQUIRED')
        raise


def nas_publish_recovery_status(state, allowed):
    original=state.get('request',{});visible=original if original.get('server') in allowed else None
    if allowed:publish_nas_status('manual-recovery-required',allowed,visible,reason='RECOVERY_REQUIRED')
    else:publish_nas_status('disabled',allowed,reason='RECOVERY_REQUIRED')


def nas_resume_stopped_activation(config,deps,descriptors,installed,payload,preflight,state,allowed):
    """Explicit operator recovery, never a speculative new source approval.
    Reuse existing signed activation journal or restore the untouched old
    stack. Do not repair a changed mount, profile, boot identity or writer.
    """
    original=state['request'];root=CONFIG_PATH.parent
    require(nas_read_state()==state and state['manifestSha256']==installed['manifest_sha256']
            and read_installed_lock()==(installed,payload),'NAS recovery generation changed')
    inhibitor=CONFIG_PATH.parent/'maintenance'/'maintenance.inhibit'
    if state['phase']=='activating':nas_finish_marker_publication(state)
    if state['phase']=='starting' and _nfs_profile_present(inhibitor):
        nas_verify_fence_file(nas_pending_activation(),nas_activation_marker(state),state['activationIdentity'])
        nas_verify_fence_file(inhibitor,b'homecloud-maintenance-v1\n',state['inhibitorIdentity'],operation=state['receiptSha256'])
    else:nas_verify_activation_fence(state)
    desired=bytes.fromhex(state['profileHex']);append=original['mode']=='append-only'
    active_path=root/(EXTERNAL_NFS_APPEND_PROFILE_NAME if append else EXTERNAL_NFS_PROFILE_NAME)
    pending_path=root/(EXTERNAL_NFS_APPEND_PENDING_NAME if append else EXTERNAL_NFS_PENDING_NAME)
    operation_journal=root/(EXTERNAL_NFS_APPEND_ACTIVATION_NAME if append else EXTERNAL_NFS_ACTIVATION_NAME)
    current=nas_authorities();old_unchanged={k:_nfs_sha(v) for k,v in current.items()}==state['authorities']
    project,_=verify_recovery_runtime(config,load_public_key(),signed_updates=True)
    ssd=read_upload_lifecycle_contract(config,installed);require(ssd['mode']=='on','NAS recovery requires SSD ON')
    if state.get('rollback') or (state['phase']=='activating' and old_unchanged and not _nfs_profile_present(operation_journal)):
        require(old_unchanged and not _nfs_profile_present(operation_journal),'NAS old-stack recovery authority changed')
        previous=bytes.fromhex(state['pendingBeforeHex']) if state['pendingBeforeHex'] is not None else None
        pending=_nfs_read_optional(pending_path,16384)
        require(pending in (previous,desired),'NAS recovery found unrelated pending source')
        if pending!=previous:
            if previous is None:pending_path.unlink();fsync_dir(root)
            else:write_private_file(pending_path,previous,gid=ROOT_GID)
        old_binding=qualified_external_compose(config,installed)
        command=qualified_compose_command(config,old_binding,upload_receipt=ssd)
        if state['phase']=='activating':
            state.update(rollback=True,rollbackAuthoritySha256=external_authority_sha256(old_binding));nas_write_state(state)
            nas_release_inhibitor_for_start(state)
        else:
            require(external_authority_sha256(old_binding)==state.get('rollbackAuthoritySha256'),'NAS rollback binding changed')
            if state['phase']=='starting':nas_complete_inhibitor_handoff(state)
        check_output(config,deps,command+['up','--detach','--no-build','--pull','never','--wait','--wait-timeout','180'],timeout=240)
        qualify_upload_runtime(config,deps,installed,project,expected_receipt=ssd)
        _,mounts=nas_partial_host_mounts(preflight,original)
        require(len(mounts)==len(state['mountIds']) and all(now is None or now==old for now,old in zip(mounts,state['mountIds'])),
                'NAS rollback found a replaced mount')
        nas_cleanup_unverified_mounts(preflight,original,mounts)
        committing=dict(state,phase='committing');nas_write_state(committing)
        require(open_active_site_edge(config,deps,descriptors,nas_state=committing),'old signed site did not reopen')
        finished=nas_terminal_state(committing,'failed','ACTIVATION_FAILED')
        marker=nas_pending_activation();nas_verify_fence_file(marker,nas_activation_marker(finished),finished['activationIdentity']);marker.unlink();fsync_dir(marker.parent)
        nas_deliver_terminal(finished,allowed);return
    require(nas_host_mount_identity(preflight,original)[1]==state['mountIds'],'NAS recovery mount ID changed')
    if state['phase']=='activating':
        if _nfs_profile_present(operation_journal):
            require(_nfs_read_optional(pending_path,16384)==desired,'NAS partial publication changed exact pending profile')
            if _nfs_read_optional(active_path,16384)!=desired:
                policy,live_allowed=read_nas_policy(preflight)
                require(original['server'] in live_allowed and _nfs_sha(policy)==state['policySha256'],
                        'NAS approval policy was revoked before publication; recovery cannot grant source')
            # The existing signed coordinator independently qualifies mixed old/new
            # authority, demands stopped containers and rolls forward only this
            # exact stored pending profile. No external process is stopped here.
            activate=activate_external_nfs_append_libraries if append else activate_external_nfs_libraries
            activate(deps,channel=active_channel(config),nas_state=state,held_descriptors=descriptors)
        else:
            # The signed coordinator may have durably retired its journal before
            # the wrapper enabled the mounts or opened the startup gate.
            unchanged_names={'local','nfs'} if append else {'local','append'}
            require(_nfs_read_optional(active_path,16384)==desired and all(_nfs_sha(current[name])==state['authorities'][name] for name in unchanged_names)
                    and qualified_external_compose(config,installed) is not None,'NAS committed profile lacks exact prior authority')
            nas_enable_before_start(config,installed,state);nas_release_inhibitor_for_start(state)
    require(state['phase'] in ('starting','committing') and read_upload_config_bytes(active_path,0o600,16384)==desired,
            'NAS recovery lacks the exact committed profile')
    binding=qualified_external_compose(config,installed)
    require(binding is not None and binding['authority_sha256']==state.get('committedAuthoritySha256')
            and binding['sha256']==state.get('committedOverlaySha256'),'NAS committed overlay receipt changed')
    if state['phase']=='starting':nas_complete_inhibitor_handoff(state)
    command=qualified_compose_command(config,binding,upload_receipt=ssd)
    if append:start_registered_append_writer(config,deps,installed,project,binding)
    rendered=json.loads(check_output(config,deps,command+['config','--format','json']))
    roles=[r for r in rendered['services'] if r!=_APPEND_ROLE]
    require(set(roles) in ({'db','backend','frontend','ingress'},{'db','backend','frontend','ingress','preview-worker'}),'NAS recovery roles changed')
    check_output(config,deps,command+['up','--detach','--no-build','--pull','never','--wait','--wait-timeout','180',*roles],timeout=240)
    qualify_upload_runtime(config,deps,installed,project,expected_receipt=ssd)
    committing=dict(state,phase='committing');nas_write_state(committing)
    require(open_active_site_edge(config,deps,descriptors,nas_state=committing),'NAS committed site did not reopen')
    finished=nas_retire_activation(committing);nas_deliver_terminal(finished,allowed)


def nas_assert_mounted_probe(state,installed):
    require(state.get('phase')=='mounted' and state['request'].get('mode')=='append-only'
            and state.get('claimedFresh') is True and type(state.get('ownedMounts')) is list
            and len(state['ownedMounts'])==2 and all(type(item) is dict for item in state['ownedMounts'])
            and state.get('profileHex') is None and state.get('mountIds') is None
            and state.get('receiptSha256') is None and state.get('manifestSha256')==installed['manifest_sha256'],
            'NAS staged append journal authority changed')


def nas_complete_mounted_probe(config,deps,descriptors,installed,payload,preflight,policy,allowed,state):
    """Complete only the owned staged append probe from a fresh archive service.

    PID1's stable pair is the durable mount identity; the original strict
    bounded observer independently verifies the fresh service's physical RO
    projection. No authority is granted by the intermediate journal.
    """
    nas_assert_mounted_probe(state,installed)
    original=state['request'];authorities=nas_authorities()
    require({name:_nfs_sha(value) for name,value in authorities.items()}==state['authorities'],
            'NAS active authorities changed during deferred observation')
    assert_no_foreign_operation(nas_state=state)
    require(not journal_exists() and not os.path.lexists(checkpoint_intent())
            and not _nfs_profile_present(nas_pending_activation()),'different operation prevents NAS observation')
    nas_ensure_pending_available(authorities)

    def confirm_owned():
        verify_ssd_rollback_locks(descriptors)
        require(nas_read_state()==state and read_installed_lock()==(installed,payload)
                and nas_authorities()==authorities and not _nfs_profile_present(nas_pending_activation())
                and not journal_exists() and not os.path.lexists(checkpoint_intent())
                and nas_host_mount_identity(preflight,original)[1]==state['ownedMounts'],
                'NAS deferred observation lost staged mount authority')

    def confirm_policy():
        confirm_owned()
        require(read_nas_policy(preflight)==(policy,allowed) and state['policySha256']==_nfs_sha(policy)
                and original['server'] in allowed,'NAS deferred observation policy changed')

    def clean_failed(reason):
        # Revoking the address forbids observation/approval, but does not
        # transfer ownership of the exact staged pair. If ownership, signed
        # source or active authority changed, the outer recovery fence wins.
        confirm_owned()
        require(verify_local_deployment(config,deps,load_public_key())==(installed,payload),
                'NAS signed source changed before staged cleanup')
        nas_cleanup_unverified_mounts(preflight,original,state['ownedMounts'])
        finished=nas_terminal_state(state,'failed',reason)
        try:_,current_allowed=read_nas_policy(preflight)
        except (Refusal,OSError,ValueError,TypeError,KeyError):current_allowed=frozenset()
        nas_deliver_terminal(finished,current_allowed)

    confirm_owned()
    if state['policySha256']!=_nfs_sha(policy) or original['server'] not in allowed:
        clean_failed('ADDRESS_NOT_ALLOWED' if original['server'] not in allowed else 'STALE_RECEIPT')
        return
    try:
        confirm_policy()
        preflight['authorize_nas_enrollment_probe'](original,allowed)
        project,_=verify_recovery_runtime(config,load_public_key(),signed_updates=True)
        require_qualified_ssd_update_source(config,deps,installed,installed,project)
        require_append_tmpfiles();nas_verify_append_ipc()
        profile,mounts=nas_observe(preflight,original,authorities)
        confirm_policy()
        require(mounts==state['ownedMounts'] and verify_local_deployment(config,deps,load_public_key())==(installed,payload),
                'NAS deferred observation authority changed')
        receipt=nas_receipt(preflight,original,installed,policy,authorities,profile,mounts)
        verified=dict(state,phase='verified',profileHex=profile.hex(),mountIds=mounts,receiptSha256=receipt)
        nas_write_state(verified);publish_nas_status('verified',allowed,original,receipt=receipt)
    except (Refusal,OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError):
        clean_failed('IDENTITY_MISMATCH')


def nas_reconcile_pending(config,deps,descriptors,*,recover=False):
    """The archive timer owns both locks, so a nonterminal left-over job is
    not still in flight. Recover only exact terminal/owned local cleanup.
    An interrupted storage activation remains fenced rather than guessing.
    """
    state=nas_read_state()
    if state is None:return False
    verify_ssd_rollback_locks(descriptors)
    installed,payload=read_installed_lock()
    require(verify_local_deployment(config,deps,load_public_key())==(installed,payload),'NAS recovery installed authority changed')
    preflight=load_signed_module(config,installed,'preflight.py',directory='deploy/linux')
    try:policy,allowed=read_nas_policy(preflight)
    except (Refusal,OSError,ValueError,TypeError,KeyError):policy,allowed=None,frozenset()
    original=state.get('request',{})
    try:
        require(state.get('format')=='homecloud-nas-private-v1' and type(original) is dict
                and preflight['parse_nas_enrollment_request'](canonical(original).encode('ascii'))==original,
                'NAS recovery private journal invalid')
        if state['phase']=='mounted':
            nas_assert_mounted_probe(state,installed)
            if not recover:
                nas_complete_mounted_probe(config,deps,descriptors,installed,payload,preflight,policy,allowed,state)
                return True
        if state['phase']=='finished':
            if state['outcome']=='connected':
                path=CONFIG_PATH.parent/(EXTERNAL_NFS_APPEND_PROFILE_NAME if original['mode']=='append-only' else EXTERNAL_NFS_PROFILE_NAME)
                require(read_upload_config_bytes(path,0o600,16384).hex()==state['profileHex']
                        and nas_host_mount_identity(preflight,original)[1]==state['mountIds'],'NAS committed terminal authority changed')
                project,_=verify_recovery_runtime(config,load_public_key(),signed_updates=True)
                require_qualified_ssd_update_source(config,deps,installed,installed,project)
                if _nfs_profile_present(nas_pending_activation()):
                    require(not _nfs_profile_present(CONFIG_PATH.parent/'maintenance'/'maintenance.inhibit'),'NAS terminal startup still inhibited')
                    nas_verify_fence_file(nas_pending_activation(),nas_activation_marker(state),state['activationIdentity'])
                    marker=nas_pending_activation();marker.unlink();fsync_dir(marker.parent)
            else:
                require(state['outcome']=='failed' and {name:_nfs_sha(value) for name,value in nas_authorities().items()}==state['authorities'],
                        'NAS failure terminal authority changed')
                if _nfs_profile_present(nas_pending_activation()):
                    require(state.get('rollback') is True and not _nfs_profile_present(CONFIG_PATH.parent/'maintenance'/'maintenance.inhibit'),'NAS failed terminal must not hide activation')
                    marker=nas_pending_activation();nas_verify_fence_file(marker,nas_activation_marker(state),state['activationIdentity']);marker.unlink();fsync_dir(marker.parent)
            nas_deliver_terminal(state,allowed);return True
        if state['phase']=='verified' and not recover and original.get('server') in allowed:
            publish_nas_status('verified',allowed,original,receipt=state['receiptSha256']);return True
        if state['phase'] in ('probing','mounted','cancelling','verified') and (recover or state['phase']!='verified'):
            require(not _nfs_profile_present(nas_pending_activation()) and {name:_nfs_sha(value) for name,value in nas_authorities().items()}==state['authorities'],
                    'NAS cleanup would affect changed active authority')
            if state.get('claimedFresh'):
                _,current=nas_partial_host_mounts(preflight,original)
                recorded=state['ownedMounts']
                require(len(current)==len(recorded) and all(now is None or now==old for now,old in zip(current,recorded)),
                        'NAS cleanup found an unowned or remounted source')
                nas_cleanup_unverified_mounts(preflight,original,current)
            finished=nas_terminal_state(state,'failed','CANCELLED' if recover else 'PROBE_FAILED')
            nas_deliver_terminal(finished,allowed);return True
        if recover and state['phase'] in ('activating','starting','committing'):
            nas_resume_stopped_activation(config,deps,descriptors,installed,payload,preflight,state,allowed);return True
        nas_publish_recovery_status(state,allowed)
        return True
    except (Refusal,OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError):
        nas_publish_recovery_status(state,allowed)
        if recover:raise
        return True


def recover_nas_enrollment(deps):
    require(os.geteuid()==0 and sys.platform=='linux' and signed_ssd_lifecycle_channel() is not None,
            'NAS recovery requires signed SSD Linux host')
    config=load_config();descriptors=acquire_operation_locks()
    try:
        require(not journal_exists() and not os.path.lexists(checkpoint_intent()),'different signed update requires recovery first')
        require(nas_reconcile_pending(config,deps,descriptors,recover=True),'no NAS operation to recover')
        require(nas_read_state() is None,'NAS activation authority needs exact stopped-state recovery')
        print('NAS_ENROLLMENT_RECOVERED')
    finally:release_operation_locks(descriptors)


def dispatch_nas_inbox(config,deps,descriptors,installed,payload,project,job):
    raw,identity=job;state=nas_read_state()
    allowed=frozenset();request=None
    try:
        preflight,ssd=nas_context(config,deps,installed,payload,project)
        policy,allowed=read_nas_policy(preflight)
        if not allowed:
            if state is not None:nas_publish_recovery_status(state,allowed)
            else:publish_nas_status('disabled',allowed,reason='POLICY_DISABLED')
            consume_nas_inbox(raw,identity);return
        request=preflight['parse_nas_enrollment_request'](raw)
        assert_no_foreign_operation(**({'nas_state':state} if state is not None else {}))
        if request['action']=='probe':
            return nas_probe_job(config,deps,descriptors,installed,payload,project,preflight,policy,allowed,request,raw,identity)
        if request['action']=='cancel':
            return nas_cancel_job(preflight,allowed,request,state,raw,identity)
        return nas_activate_job(config,deps,descriptors,installed,payload,project,preflight,ssd,policy,allowed,request,state,raw,identity)
    except (Refusal,OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError):
        # If a job already consumed the inlet, it owns its independently
        # persisted outcome. Otherwise acknowledge only the exact refused job;
        # never let stale confirmations overwrite a live receipt.
        if read_nas_inbox()==job:
            if nas_read_state()==state:
                if not allowed:
                    if state is not None:nas_publish_recovery_status(state,allowed)
                    else:publish_nas_status('disabled',allowed,reason='UNAVAILABLE')
                elif state is not None and state.get('phase')=='verified':
                    original=state['request']
                    if original['server'] in allowed:
                        publish_nas_status('verified',allowed,original,receipt=state['receiptSha256'],reason='STALE_RECEIPT')
                    else:publish_nas_status('manual-recovery-required',allowed,reason='ADDRESS_NOT_ALLOWED')
                elif state is None:
                    reason='INVALID_SOURCE' if request is None else ('ADDRESS_NOT_ALLOWED' if request.get('server') not in allowed and request['action']=='probe' else 'SOURCE_CONFLICT')
                    publish_nas_status('failed',allowed,reason=reason)
                else:publish_nas_status('manual-recovery-required',allowed,reason='RECOVERY_REQUIRED')
                consume_nas_inbox(raw,identity)
        raise


def nas_verify_append_ipc():
    for path,uid,gid,mode in ((_APPEND_IPC.parent,ROOT_UID,ROOT_GID,0o755),(_APPEND_IPC,BACKEND_UID,GID,0o700)):
        info=path.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid==uid and info.st_gid==gid and stat.S_IMODE(info.st_mode)==mode,
                'NAS append local IPC prerequisites do not match signed recipe')


def nas_prepare_append_ipc():
    # The explicit root policy refresh is outside the protected systemd worker.
    # Do NOT modify any existing unrelated tmpfiles recipe or directory.
    verify_deployment_parents(_APPEND_TMPFILES)
    for path,uid,gid,mode in ((_APPEND_IPC.parent,ROOT_UID,ROOT_GID,0o755),(_APPEND_IPC,BACKEND_UID,GID,0o700)):
        if _nfs_profile_present(path):
            info=path.lstat();require(stat.S_ISDIR(info.st_mode) and info.st_uid==uid and info.st_gid==gid and stat.S_IMODE(info.st_mode)==mode,
                                      'existing NAS append IPC path is not safely prepared')
    if not _nfs_profile_present(_APPEND_TMPFILES):
        fd=os.open(_APPEND_TMPFILES,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o644)
        with os.fdopen(fd,'wb') as stream:
            os.fchown(stream.fileno(),ROOT_UID,ROOT_GID);os.fchmod(stream.fileno(),0o644)
            stream.write(_APPEND_TMPFILES_BODY);stream.flush();os.fsync(stream.fileno())
        fsync_dir(_APPEND_TMPFILES.parent)
    require_append_tmpfiles()
    result=subprocess.run(['/usr/bin/systemd-tmpfiles','--create',str(_APPEND_TMPFILES)],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=15,check=False)
    require(result.returncode==0,'NAS append recipe could not prepare IPC')
    nas_verify_append_ipc()


def refresh_nas_policy_status(deps):
    require(os.geteuid()==0 and sys.platform=='linux' and signed_ssd_lifecycle_channel() is not None,
            'NAS policy refresh requires signed SSD Linux host')
    config=load_config();descriptors=acquire_operation_locks()
    try:
        verify_ssd_rollback_locks(descriptors);assert_no_foreign_operation()
        require(not journal_exists() and not os.path.lexists(checkpoint_intent())
                and not any(os.path.lexists(path) for path in (BASE_DIR/'inbox'/'request.json',BASE_DIR/'status'/'current.json',BASE_DIR/'status'/'archiving.json')),
                'NAS policy refresh requires idle signed host')
        installed,payload=read_installed_lock();project,_=verify_recovery_runtime(config,load_public_key(),signed_updates=True)
        preflight,_=nas_context(config,deps,installed,payload,project)
        _,allowed=read_nas_policy(preflight)
        if allowed:nas_prepare_append_ipc()
        publish_nas_status('idle' if allowed else 'disabled',allowed,reason=None if allowed else 'POLICY_DISABLED')
        print('NAS_ENROLLMENT_POLICY_REFRESHED')
    finally:release_operation_locks(descriptors)


def install_ssd(deps, *, channel):
    """Use only the existing authenticated admin inbox on a qualified SSD host."""
    require(os.geteuid() == 0 and sys.platform == 'linux', 'SSD install requires root Linux host')
    config = load_config()
    check_ssd_setup(config, channel)
    descriptors = acquire_operation_locks()
    try:
        verify_ssd_rollback_locks(descriptors)
        require(not os.path.lexists(checkpoint_intent()) and not journal_exists(),
                'interrupted SSD TEST update requires reconciliation')
        directory = BASE_DIR / 'status'
        require(not any(os.path.lexists(directory / name) for name in ('current.json', 'archiving.json')),
                'prior SSD attempt must be archived or reconciled')
        request = BASE_DIR / 'inbox' / 'request.json'
        if not os.path.lexists(request):
            return
        nas_job=read_nas_inbox()
        if nas_job is None:
            if nas_read_state() is not None:
                # A normal UI request can win the publication race just after a
                # NAS job consumes its own inlet. Never strand or execute it.
                read_request(channel);request.unlink();fsync_dir(request.parent)
                print('UPDATE_DECLINED_NAS_ENROLLMENT_PENDING');return
            assert_no_foreign_operation()
        installed, installed_payload = read_installed_lock()
        key = load_public_key()
        deployment, payload = verify_local_deployment(config, deps, key)
        require(payload == installed_payload, 'SSD installed signature differs from deployment')
        project, _ = verify_recovery_runtime(config, key, signed_updates=True)
        if nas_job is not None:
            return dispatch_nas_inbox(config,deps,descriptors,installed,installed_payload,project,nas_job)
        require_qualified_ssd_update_source(config, deps, installed, deployment, project)
        identity = read_request(channel)
        publish_status(identity, 'VALIDATION_REQUIRED', None, deps)
        request.unlink()
        fsync_dir(request.parent)
        return install_signed_bundle(config, deps, descriptors, identity, installed, ssd_forward=True)
    finally:
        release_operation_locks(descriptors)


def install(deps):
    require(os.geteuid() == 0, 'requires root')
    if not os.path.lexists(checkpoint_intent()):
        assert_upload_lifecycle_off()
    config = load_config()
    lock_fds = acquire_operation_locks()
    try:
        if dispatch_bound_ssd_recovery(config, deps, lock_fds):
            return
        assert_upload_lifecycle_off()
        if recover_checkpoint(config, deps, lock_fds):
            return
        assert_no_foreign_operation()

        if recover_bundle(config, deps) or recover_transaction(config, deps):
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
        identity = read_request(active_channel(config))
        publish_status(identity, 'VALIDATION_REQUIRED', None, deps)
        os.unlink(request_path)
        fsync_dir(BASE_DIR / 'inbox')
        installed_path = installed_lock_path()
        if installed_path.exists():
            installed, _ = read_installed_lock()
            if all(path in installed['source_files'] for path in UPGRADE_PATHS):
                return install_signed_bundle(config, deps, lock_fds, identity, installed)
        reason = 'DEPLOYMENT_INTEGRITY'
        try:
            public_der = load_public_key()
            publish_status(identity, 'RUNNING', 'VERIFY_TRUST', deps)
            reason = 'DISCOVERY_UNAVAILABLE'
            publish_status(identity, 'RUNNING', 'FETCH_MANIFEST', deps)
            lock, lock_bytes = discover_lock(identity, config, deps, public_der)
            reason = 'INCOMPATIBLE_MIGRATIONS'
            installed, previous_payload = check_installed(lock)

            reason = 'DEPLOYMENT_INTEGRITY'
            deployment_lock, _ = verify_local_deployment(
                config, deps, public_der)

            check_deployment_compatibility(deployment_lock, installed)
            reason = 'INCOMPATIBLE_DEPLOYMENT'
            check_deployment_compatibility(deployment_lock, lock)

            reason = 'DEPLOYMENT_INTEGRITY'
            verify_running_images(config, deps, installed)
            verify_database_migrations(config, deps, installed)

            reason = 'DISCOVERY_UNAVAILABLE'
            publish_status(identity, 'RUNNING', 'VERIFY_IMAGES', deps)
            verify_registry(lock, config, deps)

        except Exception as error:
            publish_status(identity, 'STOP', 'PREPARATION', deps, reason)
            print('UPDATE_STOP ' + reason, file=sys.stderr)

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


def decode_share_runtime_value(key, value):
    quoted = value.startswith("'") and value.endswith("'")
    if quoted:
        value = value[1:-1]

    require(
        quoted or ('$' not in value and value == value.strip()),
        'invalid recovery runtime environment: ' + key,
    )

    if key == 'SHARE_MIME_POLICY':
        valid = value in ('all', 'allowlist')
    elif key == 'ALLOWED_SHARE_MIME_TYPES':
        component = r'[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,126}'
        valid = all(
            re.fullmatch(component + '/' + component, item.strip(' '))
            is not None
            for item in value.split(',')
        )
    else:
        digits = value.lstrip('0')
        maximum = '9007199254740991'
        valid = bool(
            re.fullmatch(r'[0-9]+', value)
            and digits
            and (
                len(digits) < len(maximum)
                or len(digits) == len(maximum) and digits <= maximum
            )
        )

    require(valid, 'invalid recovery runtime environment: ' + key)
    return value


def validate_runtime_share_policy(values):
    settings = share_policy_values(values)
    mode = settings.get(
        'SHARE_MIME_POLICY',
        'allowlist' if 'ALLOWED_SHARE_MIME_TYPES' in settings else 'all',
    )
    require(
        (mode == 'allowlist') == ('ALLOWED_SHARE_MIME_TYPES' in settings),
        'invalid recovery runtime environment: conflicting share policy',
    )


def read_runtime_values(config):
    return parse_runtime_values(
        read_deployment_file(env_path(config), 0o600)
    )


def parse_runtime_values(raw):

    require(len(raw) <= 65536, 'runtime.env too large')

    values = {}

    for line in raw.decode().splitlines():
        key, sep, value = line.partition('=')

        if not sep or key.startswith('#'):
            continue

        require(key not in values,
                'duplicate runtime environment key: ' + key)

        values[key] = (
            decode_share_runtime_value(key, value)
            if key in SHARE_POLICY_KEYS else value.strip()
        )

    validate_runtime_share_policy(values)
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


def check_output(config, deps, args, *, timeout=60):
    result = deps.run(
        args, env=compose_env(config), timeout=timeout)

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


def bootstrap(deps, *, ssd_channel=None):
    """First-time binding: locate the signed release whose images are EXACTLY
    the installed ones and persist it as installed-lock.json. Refuses when a
    lock already exists or no published signed release matches — updates stay
    unavailable rather than guessing the deployment evidence."""
    require(os.geteuid() == 0, 'requires root')
    config = load_config()
    ssd = check_ssd_setup(config, ssd_channel)
    lock_fds = acquire_operation_locks()
    try:
        assert_no_foreign_operation()

        require(
            not journal_exists() and not os.path.lexists(checkpoint_intent()),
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

        if ssd:
            project, _ = verify_recovery_runtime(config, public_der, signed_updates=True)
            upload = require_qualified_ssd_update_source(config, deps, lock, lock, project)
            compatibility = load_signed_module(config, lock, 'update-compatibility.py')
            check_applied_history(config, deps, compatibility, lock, upload_receipt=upload)
            smoke_https(config, deps)
            require(read_upload_lifecycle_contract(config, lock) == upload,
                    'signed SSD source changed before writing installed lock')
        else:
            smoke(config, deps, lock)
        prepare_site_edge_bootstrap_receipt(lock,lock_bytes)
        write_installed_lock(lock_bytes)
    finally:
        release_operation_locks(lock_fds)



# First site-edge enrollment is intentionally NOT invoked from archive until the
# activation journal, private ingress transport and rollback controller are ready.
# This is a read-only preflight for the *already installed* signed generation.
SITE_EDGE_ENROLLMENT_ASSETS = (
    'deploy/site-edge/maintenance_contract.py',
    'deploy/site-edge/maintenance.html',
    'deploy/site-edge/maintenance.json',
    'deploy/site-edge/maintenance-admin.html',
)
SITE_EDGE_INGRESS_REPOSITORY = 'ghcr.io/sv3t0v1k/homecloud-sec03-ingress'


# BEGIN GENERATED SITE EDGE CAPSULE
SITE_EDGE_EMBEDDED_B64 = {
    'deploy/site-edge/maintenance_contract.py': (
        'IiIiSW5kZXBlbmRlbnQgSFRUUC9zdGF0ZSBwb2xpY3kgY2Fwc3VsZTsgbm90IHdpcmVkIGludG8gdGhlIGxpdmUg'
        'aW5ncmVzcyB5ZXQuCgpUaGUgaG9zdCBzdXBwbGllcyBhbHJlYWR5IHZlcmlmaWVkIGF1dGhvcml0eSBhbmQgb3du'
        'cyBhbnkgUkVBRFkgbWFya2VyLiBUaGlzCm1vZHVsZSBkb2VzIG5vdCB2ZXJpZnkgc2lnbmF0dXJlcywgaW5zcGVj'
        'dCBEb2NrZXIsIGNoYW5nZSBwb3J0cywgb3IgZ3JhbnQgYWNjZXNzLgoiIiIKZnJvbSBkYXRhY2xhc3NlcyBpbXBv'
        'cnQgZGF0YWNsYXNzCmltcG9ydCBiYXNlNjQKaW1wb3J0IGhhc2hsaWIKaW1wb3J0IHJlCmZyb20gdHlwaW5nIGlt'
        'cG9ydCBPcHRpb25hbAoKIyBFeGFjdCBicm93c2VyIG5hdmlnYXRpb24gcm91dGVzIGF0IHYxLjAuOSAoZnJvbnRl'
        'bmQvc3JjL0FwcC50c3gpLiBVbmtub3duCiMgcm91dGVzLCBhc3NldHMsIEFQSSBhbmQgZG93bmxvYWRzIG11c3Qg'
        'bm90IGJlIHJld3JpdHRlbiBpbnRvIGFuIEhUTUwgYm9keS4KRE9DVU1FTlRfUk9VVEUgPSByJ14oPzovfC9sb2dp'
        'bi8/fC9tYWludGVuYW5jZS1hZG1pbnwvZmlsZXMvP3wvZmlsZXMvKD86Zm9sZGVycy9bXi9dK3x0cmFzaHxmYXZv'
        'cml0ZXN8c2VhcmNofGxpYnJhcmllcyg/Oi9bXi9dKyk/fHByZXZpZXcvaG9saWRheXMpLz98Lyg/OnNoYXJlfGxp'
        'YnJhcnktc2hhcmUpL1teL10rLz8pJCcKIyBSZXNwZWN0IGFuIGV4cGxpY2l0bHkgdW5hY2NlcHRhYmxlIEhUTUwg'
        'bWVkaWEgcmFuZ2UgKHE9MCkuIENvbnRlbnQKIyBuZWdvdGlhdGlvbiBuZXZlciBjaGFuZ2VzIHRoZSBpbmRlcGVu'
        'ZGVudGx5IGFsbG93bGlzdGVkIEFQSS9wYXRoIGJvdW5kYXJ5LgpIVE1MX0FDQ0VQVCA9IHInKD86XnwsXHMqKXRl'
        'eHQvaHRtbCg/PVxzKig/Ojt8LHwkKSkoPyFbXixdKjtccypxXHMqPVxzKjAoPzpcLjAqKT8oPz1ccyooPzo7fCx8'
        'JCkpKScKSEVYNjQgPSByZS5jb21waWxlKHInWzAtOWEtZl17NjR9XFonKQpIRVgzMiA9IHJlLmNvbXBpbGUocidb'
        'MC05YS1mXXszMn1cWicpCgoKZGVmIGNsb3NlZF9ib2R5KG1ldGhvZDogc3RyLCBub3JtYWxpemVkX3BhdGg6IHN0'
        'ciwgYWNjZXB0OiBzdHIsIGJ5dGVfcmFuZ2U6IHN0ciA9ICcnKSAtPiBzdHI6CiAgICAiIiJSZWZlcmVuY2UgbW9k'
        'ZWwgZm9yIHRoZSBzYW1lIHJlZ2V4IGFuZCBmbGFncyByZW5kZXJlZCBpbnRvIG5naW54IG1hcHMuIiIiCiAgICBp'
        'c19kb2N1bWVudCA9ICgKICAgICAgICBtZXRob2QgaW4gKCdHRVQnLCAnSEVBRCcpCiAgICAgICAgYW5kIG5vdCBi'
        'eXRlX3JhbmdlCiAgICAgICAgYW5kIHJlLmZ1bGxtYXRjaChET0NVTUVOVF9ST1VURSwgbm9ybWFsaXplZF9wYXRo'
        'KSBpcyBub3QgTm9uZQogICAgICAgIGFuZCByZS5zZWFyY2goSFRNTF9BQ0NFUFQsIGFjY2VwdCwgZmxhZ3M9cmUu'
        'SUdOT1JFQ0FTRSkgaXMgbm90IE5vbmUKICAgICkKICAgIHJldHVybiAnbWFpbnRlbmFuY2UuaHRtbCcgaWYgaXNf'
        'ZG9jdW1lbnQgZWxzZSAnbWFpbnRlbmFuY2UuanNvbicKCgpkZWYgcmVuZGVyX25naW54X2NvbnRyYWN0KCk6CiAg'
        'ICAiIiJSZXR1cm4gaHR0cC1jb250ZXh0IG1hcHMsIG9yZGluYXJ5LXJvdXRlIGdhdGUsIGludGVybmFsIHNlcnZl'
        'ciBsb2NhdGlvbnMuCgogICAgQ2FsbGVycyBpbnRlZ3JhdGUgYSBnYXRlIE9OTFkgYWZ0ZXIgcHVibGljIGhvc3Qv'
        'QUNNRS9vcGVyYXRpb25hbCByZXN0cmljdGlvbnMuCiAgICBFeGlzdGluZyBtYW51YWwtcmVjb3ZlcnkgYWxsb3ds'
        'aXN0aW5nIGFuZCB0cnVzdGVkIHVwc3RyZWFtIGFyZSBzZXBhcmF0ZSB3b3JrLgogICAgTm8gcmVxdWVzdC9oZWFk'
        'ZXIgaW50ZXJwb2xhdGlvbiBpbnRvIHN0YXRpYyBmaWxlIGNvbnRlbnQgb3IgZmlsZXN5c3RlbSBwYXRocy4KICAg'
        'ICIiIgogICAgbWFwcyA9IGYnJydtYXAgJHJlcXVlc3RfbWV0aG9kICRoY19tYWludGVuYW5jZV9kb2N1bWVudF9t'
        'ZXRob2Qge3sKICAgIGRlZmF1bHQgMDsKICAgIEdFVCAxOwogICAgSEVBRCAxOwp9fQptYXAgJGh0dHBfcmFuZ2Ug'
        'JGhjX21haW50ZW5hbmNlX25vX3JhbmdlIHt7CiAgICBkZWZhdWx0IDA7CiAgICAiIiAxOwp9fQptYXAgJHVyaSAk'
        'aGNfbWFpbnRlbmFuY2VfZG9jdW1lbnRfcm91dGUge3sKICAgIGRlZmF1bHQgMDsKICAgICJ+e0RPQ1VNRU5UX1JP'
        'VVRFfSIgMTsKfX0KbWFwICRodHRwX2FjY2VwdCAkaGNfbWFpbnRlbmFuY2VfYWNjZXB0c19odG1sIHt7CiAgICBk'
        'ZWZhdWx0IDA7CiAgICAifip7SFRNTF9BQ0NFUFR9IiAxOwp9fQptYXAgIiRoY19tYWludGVuYW5jZV9kb2N1bWVu'
        'dF9tZXRob2QkaGNfbWFpbnRlbmFuY2Vfbm9fcmFuZ2UkaGNfbWFpbnRlbmFuY2VfZG9jdW1lbnRfcm91dGUkaGNf'
        'bWFpbnRlbmFuY2VfYWNjZXB0c19odG1sIiAkaGNfbWFpbnRlbmFuY2VfYXNzZXQge3sKICAgIGRlZmF1bHQgbWFp'
        'bnRlbmFuY2UuanNvbjsKICAgIDExMTEgbWFpbnRlbmFuY2UuaHRtbDsKfX0KbWFwICIkcmVxdWVzdF9tZXRob2Q6'
        'JHVyaSIgJGhjX21hbnVhbF9yZWNvdmVyeV9hbGxvd2VkIHt7CiAgICBkZWZhdWx0IDA7CiAgICAifl5QT1NUOi9h'
        'cGkvdjEvYXV0aC8obG9naW58bG9nb3V0KSQiIDE7CiAgICAifl4oR0VUfFBVVCk6L2FwaS92MS9hZG1pbi9zaXRl'
        'LW1haW50ZW5hbmNlJCIgMTsKfX0KJycnCiAgICAjIG5naW54J3MgZHluYW1pYyBmaWxlIGNoZWNrIG1pc3NlcyBp'
        'bnZhbGlkIGNvbnRlbnQgYnkgZGVzaWduOiBSRUFEWSBpcyBhCiAgICAjIHBvc2l0aXZlIG1hcmtlciwgaW4gYSBy'
        'b290LWdvdmVybmVkIHBlci1lZGdlIHByb2Nlc3MgdG1wZnMsIG5vdCB1c2VyIGlucHV0LgogICAgIyBEbyBOT1Qg'
        'ZW5hYmxlIG9wZW5fZmlsZV9jYWNoZTogZXZlcnkgcmVxdWVzdCBtdXN0IG9ic2VydmUgdGhlIGN1cnJlbnQgZ2F0'
        'ZS4KICAgICMgTmF0aXZlIGFwcGxpY2F0aW9uIDUwMyBzdGF5cyB1bm1vZGlmaWVkIGJlY2F1c2UgaW50ZXJjZXB0'
        'X2Vycm9ycyBpcyBvZmYuCiAgICBnYXRlID0gJycnb3Blbl9maWxlX2NhY2hlIG9mZjsKcHJveHlfaW50ZXJjZXB0'
        'X2Vycm9ycyBvZmY7CmVycm9yX3BhZ2UgNTAzID01MDMgL19faGNfc2l0ZV9lZGdlX18vJGhjX21haW50ZW5hbmNl'
        'X2Fzc2V0OwppZiAoIS1mIC9ydW4vaG9tZWNsb3VkLXNpdGUtZWRnZS9SRUFEWSkgeyByZXR1cm4gNTAzOyB9CnNl'
        'dCAkaGNfbWFudWFsX2dhdGUgMTsKaWYgKCEtZiAvcnVuL2hvbWVjbG91ZC1zaXRlLW1hbnVhbC9PUEVOKSB7IHNl'
        'dCAkaGNfbWFudWFsX2dhdGUgJGhjX21hbnVhbF9yZWNvdmVyeV9hbGxvd2VkOyB9CmlmICgkaGNfbWFudWFsX2dh'
        'dGUgPSAwKSB7IHJldHVybiA1MDM7IH0KJycnCiAgICBzZWN1cml0eSA9ICcnJyAgICBhZGRfaGVhZGVyIFJldHJ5'
        'LUFmdGVyIDYwIGFsd2F5czsKICAgIGFkZF9oZWFkZXIgQ2FjaGUtQ29udHJvbCAibm8tc3RvcmUiIGFsd2F5czsK'
        'ICAgIGFkZF9oZWFkZXIgU3RyaWN0LVRyYW5zcG9ydC1TZWN1cml0eSAibWF4LWFnZT0zMTUzNjAwMCIgYWx3YXlz'
        'OwogICAgYWRkX2hlYWRlciBYLUNvbnRlbnQtVHlwZS1PcHRpb25zICJub3NuaWZmIiBhbHdheXM7CiAgICBhZGRf'
        'aGVhZGVyIFJlZmVycmVyLVBvbGljeSAibm8tcmVmZXJyZXIiIGFsd2F5czsKICAgIGFkZF9oZWFkZXIgWC1GcmFt'
        'ZS1PcHRpb25zICJERU5ZIiBhbHdheXM7CiAgICBhZGRfaGVhZGVyIFBlcm1pc3Npb25zLVBvbGljeSAiY2FtZXJh'
        'PSgpLCBtaWNyb3Bob25lPSgpLCBnZW9sb2NhdGlvbj0oKSIgYWx3YXlzOwogICAgYWRkX2hlYWRlciBDb250ZW50'
        'LVNlY3VyaXR5LVBvbGljeSAiZGVmYXVsdC1zcmMgJ25vbmUnOyBzdHlsZS1zcmMgJ3Vuc2FmZS1pbmxpbmUnOyBm'
        'cmFtZS1hbmNlc3RvcnMgJ25vbmUnOyBiYXNlLXVyaSAnbm9uZSc7IGZvcm0tYWN0aW9uICdub25lJyIgYWx3YXlz'
        'OwonJycKICAgIGxvY2F0aW9ucyA9ICcnCiAgICBmb3Igc3VmZml4LCBtaW1lIGluICgoJ2h0bWwnLCAndGV4dC9o'
        'dG1sJyksICgnanNvbicsICdhcHBsaWNhdGlvbi9qc29uJykpOgogICAgICAgIGxvY2F0aW9ucyArPSBmJycnbG9j'
        'YXRpb24gPSAvX19oY19zaXRlX2VkZ2VfXy9tYWludGVuYW5jZS57c3VmZml4fSB7ewogICAgaW50ZXJuYWw7CiAg'
        'ICBhbGlhcyAvdXNyL3NoYXJlL2hvbWVjbG91ZC1zaXRlLWVkZ2UvbWFpbnRlbmFuY2Uue3N1ZmZpeH07CiAgICB0'
        'eXBlcyB7eyB9fQogICAgZGVmYXVsdF90eXBlIHttaW1lfTsKICAgIGNoYXJzZXQgdXRmLTg7CntzZWN1cml0eX19'
        'fQonJycKICAgIHJldHVybiBtYXBzLCBnYXRlLCBsb2NhdGlvbnMKCgpkZWYgcmVuZGVyX21hbnVhbF9yZWNvdmVy'
        'eV9sb2NhdGlvbihhZG1pbl9wYWdlOiBieXRlcyk6CiAgICAiIiJPbmx5IGEgc2luZ2xlIGV4YWN0IHNpZ25lZCBp'
        'bmxpbmUgc2NyaXB0LCBuZXZlciBhcmJpdHJhcnkgc2NyaXB0LXNyYy4KCiAgICBUaGlzIGxvY2F0aW9uIGlzIGF2'
        'YWlsYWJsZSBzb2xlbHkgdW5kZXIgdGhlIHZlcmlmaWVkIGhvc3QgUkVBRFkgaW4gdGhlCiAgICBtYW51YWwtY2xv'
        'c2VkIHN0YXRlOyBsb2dpbiBhbmQgYWRtaW4gQVBJIGF1dGhvcml6YXRpb24gYXJlIHN0aWxsIGJhY2tlbmQKICAg'
        'IEpXVC9yb2xlIGNoZWNrcy4gQXV0b21hdGljIG91dGFnZSBuZXZlciByZWFjaGVzIGFueSByZWNvdmVyeSBBUEku'
        'CiAgICAiIiIKICAgIGlmIHR5cGUoYWRtaW5fcGFnZSkgaXMgbm90IGJ5dGVzIG9yIG5vdCAwIDwgbGVuKGFkbWlu'
        'X3BhZ2UpIDw9IDMyNzY4OgogICAgICAgIHJhaXNlIFZhbHVlRXJyb3IoJ2ludmFsaWQgc2lnbmVkIG1haW50ZW5h'
        'bmNlIHJlY292ZXJ5IGFzc2V0JykKICAgIHNjcmlwdHM9cmUuZmluZGFsbChicic8c2NyaXB0PiguKj8pPC9zY3Jp'
        'cHQ+JyxhZG1pbl9wYWdlLHJlLlMpCiAgICBpZiBsZW4oc2NyaXB0cykhPTEgb3IgbGVuKHJlLmZpbmRhbGwoYnIn'
        'PHNjcmlwdCg/OlxzfD4pJyxhZG1pbl9wYWdlLHJlLkkpKSE9MToKICAgICAgICByYWlzZSBWYWx1ZUVycm9yKCd1'
        'bnN1cHBvcnRlZCBzaWduZWQgcmVjb3Zlcnkgc2NyaXB0IGxheW91dCcpCiAgICBzY3JpcHRfaGFzaD1iYXNlNjQu'
        'YjY0ZW5jb2RlKGhhc2hsaWIuc2hhMjU2KHNjcmlwdHNbMF0pLmRpZ2VzdCgpKS5kZWNvZGUoJ2FzY2lpJykKICAg'
        'IHJldHVybiBmJycnbG9jYXRpb24gPSAvbWFpbnRlbmFuY2UtYWRtaW4ge3sKICAgIG9wZW5fZmlsZV9jYWNoZSBv'
        'ZmY7CiAgICBlcnJvcl9wYWdlIDUwMyA9NTAzIC9fX2hjX3NpdGVfZWRnZV9fLyRoY19tYWludGVuYW5jZV9hc3Nl'
        'dDsKICAgIGlmICghLWYgL3J1bi9ob21lY2xvdWQtc2l0ZS1lZGdlL1JFQURZKSB7eyByZXR1cm4gNTAzOyB9fQog'
        'ICAgaWYgKC1mIC9ydW4vaG9tZWNsb3VkLXNpdGUtbWFudWFsL09QRU4pIHt7IHJldHVybiA0MDQ7IH19CiAgICBp'
        'ZiAoJHJlcXVlc3RfbWV0aG9kICF+IF4oR0VUfEhFQUQpJCkge3sgcmV0dXJuIDUwMzsgfX0KICAgIGlmICgkaHR0'
        'cF9yYW5nZSAhPSAiIikge3sgcmV0dXJuIDUwMzsgfX0KICAgIGFsaWFzIC91c3Ivc2hhcmUvaG9tZWNsb3VkLXNp'
        'dGUtZWRnZS9tYWludGVuYW5jZS1hZG1pbi5odG1sOwogICAgdHlwZXMge3sgfX0KICAgIGRlZmF1bHRfdHlwZSB0'
        'ZXh0L2h0bWw7CiAgICBjaGFyc2V0IHV0Zi04OwogICAgYWRkX2hlYWRlciBDYWNoZS1Db250cm9sICJuby1zdG9y'
        'ZSIgYWx3YXlzOwogICAgYWRkX2hlYWRlciBTdHJpY3QtVHJhbnNwb3J0LVNlY3VyaXR5ICJtYXgtYWdlPTMxNTM2'
        'MDAwIiBhbHdheXM7CiAgICBhZGRfaGVhZGVyIFgtQ29udGVudC1UeXBlLU9wdGlvbnMgIm5vc25pZmYiIGFsd2F5'
        'czsKICAgIGFkZF9oZWFkZXIgUmVmZXJyZXItUG9saWN5ICJuby1yZWZlcnJlciIgYWx3YXlzOwogICAgYWRkX2hl'
        'YWRlciBYLUZyYW1lLU9wdGlvbnMgIkRFTlkiIGFsd2F5czsKICAgIGFkZF9oZWFkZXIgUGVybWlzc2lvbnMtUG9s'
        'aWN5ICJjYW1lcmE9KCksIG1pY3JvcGhvbmU9KCksIGdlb2xvY2F0aW9uPSgpIiBhbHdheXM7CiAgICBhZGRfaGVh'
        'ZGVyIENvbnRlbnQtU2VjdXJpdHktUG9saWN5ICJkZWZhdWx0LXNyYyAnbm9uZSc7IHNjcmlwdC1zcmMgJ3NoYTI1'
        'Ni17c2NyaXB0X2hhc2h9JzsgY29ubmVjdC1zcmMgJ3NlbGYnOyBzdHlsZS1zcmMgJ3Vuc2FmZS1pbmxpbmUnOyBm'
        'cmFtZS1hbmNlc3RvcnMgJ25vbmUnOyBiYXNlLXVyaSAnbm9uZSc7IGZvcm0tYWN0aW9uICdub25lJyIgYWx3YXlz'
        'Owp9fQonJycKCgpQUklWQVRFX0lOR1JFU1NfU09DS0VUID0gJy9ydW4vaG9tZWNsb3VkLXNpdGUtcHJpdmF0ZS9p'
        'bmdyZXNzLnNvY2snCgoKZGVmIHJlbmRlcl9wcml2YXRlX3RyYW5zcG9ydChsZWdhY3lfdGVtcGxhdGU6IHN0ciwg'
        'YWRtaW5fcGFnZTogYnl0ZXMpOgogICAgIiIiRGVyaXZlIG91dGVyIGFuZCBpbm5lciBuZ2lueCBjb25maWdzIGZy'
        'b20gdGhlICp2ZXJpZmllZCBzaWduZWQqIHRlbXBsYXRlLgoKICAgIFRoaXMgc3RydWN0dXJhbCB0cmFuc2Zvcm0g'
        'ZGVsaWJlcmF0ZWx5IGFjY2VwdHMgb25seSB0aGUgdjEuMC45IGxpc3RlbmVyCiAgICBhbmQgdXBzdHJlYW0gY29u'
        'dHJhY3QuIFRoZSBob3N0IG11c3QgYmluZCB0aGUgaW5wdXQgYnl0ZXMgdG8gdGhhdCBzaWduZWQKICAgIGdlbmVy'
        'YXRpb24gYmVmb3JlIGNhbGxpbmcgaXQuIEl0IGRvZXMgbm90IGVucm9sbCBlaXRoZXIgY29udGFpbmVyLgogICAg'
        'IiIiCiAgICBpZiB0eXBlKGxlZ2FjeV90ZW1wbGF0ZSkgaXMgbm90IHN0ciBvciBsZW4obGVnYWN5X3RlbXBsYXRl'
        'KSA+IDY1NTM2OgogICAgICAgIHJhaXNlIFZhbHVlRXJyb3IoJ3Vuc3VwcG9ydGVkIGxlZ2FjeSBpbmdyZXNzIHRl'
        'bXBsYXRlJykKICAgIGxpc3RlbnMgPSByZS5maW5kYWxsKHInXGJsaXN0ZW5bIFx0XStbXjtdKzsnLCBsZWdhY3lf'
        'dGVtcGxhdGUpCiAgICBwcm94aWVzID0gcmUuZmluZGFsbChyJ1xicHJveHlfcGFzc1sgXHRdK1teO10rOycsIGxl'
        'Z2FjeV90ZW1wbGF0ZSkKICAgIGV4cGVjdGVkX2xpc3RlbnMgPSBbJ2xpc3RlbiA4MCBkZWZhdWx0X3NlcnZlcjsn'
        'LCAnbGlzdGVuIDQ0MyBzc2wgZGVmYXVsdF9zZXJ2ZXI7JywgJ2xpc3RlbiA0NDMgc3NsOyddCiAgICBmcm9udGVu'
        'ZCA9ICdwcm94eV9wYXNzIGh0dHA6Ly9mcm9udGVuZDo4MDsnCiAgICBpZiAobGlzdGVucyAhPSBleHBlY3RlZF9s'
        'aXN0ZW5zIG9yIHByb3hpZXMgIT0gW2Zyb250ZW5kXSAqIDMKICAgICAgICAgICAgb3IgbGVnYWN5X3RlbXBsYXRl'
        'LmNvdW50KCcgICAgJyArIGZyb250ZW5kKSAhPSAzCiAgICAgICAgICAgIG9yIG5vdCBsZWdhY3lfdGVtcGxhdGUu'
        'cnN0cmlwKCkuZW5kc3dpdGgoJ30nKQogICAgICAgICAgICBvciAnc2V0X3JlYWxfaXBfZnJvbScgaW4gbGVnYWN5'
        'X3RlbXBsYXRlIG9yICdyZWFsX2lwX2hlYWRlcicgaW4gbGVnYWN5X3RlbXBsYXRlCiAgICAgICAgICAgIG9yICdl'
        'cnJvcl9wYWdlIDUwMycgaW4gbGVnYWN5X3RlbXBsYXRlKToKICAgICAgICByYWlzZSBWYWx1ZUVycm9yKCdsZWdh'
        'Y3kgaW5ncmVzcyBsaXN0ZW5lci91cHN0cmVhbSBjb250cmFjdCBjaGFuZ2VkJykKCiAgICBtYXBzLCBnYXRlLCBs'
        'b2NhdGlvbnMgPSByZW5kZXJfbmdpbnhfY29udHJhY3QoKQogICAgaW5kZW50ZWRfZ2F0ZSA9ICdcbicuam9pbign'
        'ICAgICcgKyBsaW5lIGZvciBsaW5lIGluIGdhdGUuc3RyaXAoKS5zcGxpdGxpbmVzKCkpCiAgICBvdXRlciA9IGxl'
        'Z2FjeV90ZW1wbGF0ZS5yZXBsYWNlKAogICAgICAgICcgICAgJyArIGZyb250ZW5kLAogICAgICAgIGluZGVudGVk'
        'X2dhdGUgKyAnXG4gICAgcHJveHlfcGFzcyBodHRwOi8vdW5peDonICsgUFJJVkFURV9JTkdSRVNTX1NPQ0tFVCAr'
        'ICc6OycsCiAgICApCiAgICAjIFRoZSBmaW5hbCBzZXJ2ZXIgaXMgdGhlIHRydXN0ZWQgVExTIGhvc3QgKHRoZSBv'
        'dGhlciB0d28gYXJlIHRoZSBvcmlnaW5hbAogICAgIyBIVFRQL0FDTUUgYW5kIHVua25vd24taG9zdCBUTFMgYm91'
        'bmRhcmllcykuIEVycm9yIGFzc2V0cyBhcmUgaW50ZXJuYWwuCiAgICBsb2NhdGlvbnMgKz0gcmVuZGVyX21hbnVh'
        'bF9yZWNvdmVyeV9sb2NhdGlvbihhZG1pbl9wYWdlKQogICAgb3V0ZXIgPSBvdXRlci5yc3RyaXAoKVs6LTFdICsg'
        'J1xuJyArICdcbicuam9pbignICAnICsgbGluZSBmb3IgbGluZSBpbiBsb2NhdGlvbnMuc3RyaXAoKS5zcGxpdGxp'
        'bmVzKCkpICsgJ1xufVxuJwoKICAgICMgVGhlIGlubmVyIGtlZXBzIGl0cyBleGlzdGluZyBsb29wYmFjayBIVFRQ'
        'UyBoZWFsdGhjaGVjaywgYnV0IGV4cG9zZXMgbm8KICAgICMgbmV0d29yayBsaXN0ZW5lciB0byB0aGUgYXBwIG5l'
        'dHdvcmsgb3IgaG9zdC4gVGhlIHByaXZhdGUgc29ja2V0IGlzIHNoYXJlZAogICAgIyBvbmx5IGJ5IHRoZSB0d28g'
        'cXVhbGlmaWVkIGNvbnRhaW5lcnMsIGluIGEgcm9vdC1nb3Zlcm5lZCBkaXJlY3RvcnkuIFRoZQogICAgIyBvdXRl'
        'ciBvdmVyd3JpdGVzIGZvcndhcmRpbmcgbWV0YWRhdGE7IG9ubHkgdGhhdCBzb2NrZXQgaXMgdHJ1c3RlZCBoZXJl'
        'LgogICAgaW5uZXIgPSBsZWdhY3lfdGVtcGxhdGUucmVwbGFjZSgnbGlzdGVuIDgwIGRlZmF1bHRfc2VydmVyOycs'
        'ICdsaXN0ZW4gMTI3LjAuMC4xOjgwIGRlZmF1bHRfc2VydmVyOycpCiAgICBpbm5lciA9IGlubmVyLnJlcGxhY2Uo'
        'J2xpc3RlbiA0NDMgc3NsIGRlZmF1bHRfc2VydmVyOycsCiAgICAgICAgICAgICAgICAgICAgICAgICAgJ2xpc3Rl'
        'biAxMjcuMC4wLjE6NDQzIHNzbCBkZWZhdWx0X3NlcnZlcjtcbiAgbGlzdGVuIHVuaXg6JyArIFBSSVZBVEVfSU5H'
        'UkVTU19TT0NLRVQgKyAnIGRlZmF1bHRfc2VydmVyOycpCiAgICBpbm5lciA9IGlubmVyLnJlcGxhY2UoJ2xpc3Rl'
        'biA0NDMgc3NsOycsCiAgICAgICAgICAgICAgICAgICAgICAgICAgJ2xpc3RlbiAxMjcuMC4wLjE6NDQzIHNzbDtc'
        'biAgbGlzdGVuIHVuaXg6JyArIFBSSVZBVEVfSU5HUkVTU19TT0NLRVQgKyAnO1xuJwogICAgICAgICAgICAgICAg'
        'ICAgICAgICAgICcgIHNldF9yZWFsX2lwX2Zyb20gdW5peDo7XG4gIHJlYWxfaXBfaGVhZGVyIFgtRm9yd2FyZGVk'
        'LUZvcjtcbiAgcmVhbF9pcF9yZWN1cnNpdmUgb2ZmOycpCiAgICByZXR1cm4gbWFwcywgb3V0ZXIsIGlubmVyCgoK'
        'ZGVmIHJlbmRlcl9lZGdlX21haW5fY29uZmlnKCk6CiAgICAiIiJFeHBsaWNpdCBtYWluIGNvbmZpZyBhdm9pZHMg'
        'b3ZlcmxhcHBpbmcgL3Zhci9ydW7ihpIvcnVuIHRtcGZzIG1vdW50cy4iIiIKICAgIHJldHVybiAiIiJ1c2VyIG5n'
        'aW54Owp3b3JrZXJfcHJvY2Vzc2VzIGF1dG87CmVycm9yX2xvZyBzdGRlcnIgbm90aWNlOwpwaWQgL3J1bi9ob21l'
        'Y2xvdWQtc2l0ZS1lZGdlL25naW54LnBpZDsKZXZlbnRzIHsgd29ya2VyX2Nvbm5lY3Rpb25zIDEwMjQ7IH0KaHR0'
        'cCB7CiAgICBpbmNsdWRlIC9ldGMvbmdpbngvbWltZS50eXBlczsKICAgIGRlZmF1bHRfdHlwZSBhcHBsaWNhdGlv'
        'bi9vY3RldC1zdHJlYW07CiAgICBhY2Nlc3NfbG9nIG9mZjsKICAgIHNlbmRmaWxlIG9uOwogICAga2VlcGFsaXZl'
        'X3RpbWVvdXQgNjU7CiAgICBpbmNsdWRlIC9ldGMvbmdpbngvY29uZi5kLyouY29uZjsKfQoiIiIKCgpkZWYgcmVu'
        'ZGVyX2VkZ2VfYm9vdF9zY3JpcHRzKCk6CiAgICAiIiJGaXhlZCByb290LW9ubHkgc2NyaXB0cyBmb3IgdGhlIGV4'
        'YWN0IHN0YW5kYWxvbmUgZWRnZSBjb250YWluZXIuCgogICAgUkVBRFkgaXMgZGVsaWJlcmF0ZWx5IGVwaGVtZXJh'
        'bCBpbiByb290LW93bmVkIHRtcGZzLiBFdmVuIHRoZSBzYW1lIERvY2tlcgogICAgY29udGFpbmVyIElEIG5lZWRz'
        'IGEgZnJlc2ggc3RhcnQgbm9uY2UgYWZ0ZXIgYSByZXN0YXJ0LiBUaGUgaG9zdCBjaGVja3MKICAgIHNpZ25lZCBn'
        'ZW5lcmF0aW9uLCBleGFjdCBvd25lcnNoaXAsIGFjdHVhbCBoZWFsdGggYW5kIGJvdGggbWFpbnRlbmFuY2UKICAg'
        'IGNhdXNlcyBiZWZvcmUgY2FsbGluZyB0aGUgZ2F0ZSBzY3JpcHQ7IG5vbmNlIGNoZWNraW5nIGluc2lkZSB0aGUg'
        'Y29udGFpbmVyCiAgICBjbG9zZXMgdGhlIGhvc3QtY2hlY2svZXhlYyByYWNlLiBUaGlzIGlzIG5vdCBhbiBhcHAv'
        'YWRtaW4gY29tbWFuZCBpbnRlcmZhY2UuCiAgICAiIiIKICAgIGNvbW1vbiA9IHInJycjIS9iaW4vc2gKc2V0IC1l'
        'dQpzdGF0ZT0vcnVuL2hvbWVjbG91ZC1zaXRlLWVkZ2UKdGVzdCAiJChpZCAtdSkiID0gMAp0ZXN0IC1kICIkc3Rh'
        'dGUiICYmIHRlc3QgISAtTCAiJHN0YXRlIgp0ZXN0ICIkKHN0YXQgLWMgJyV1OiVnOiVhJyAiJHN0YXRlIikiID0g'
        'JzA6MDo3NTUnCnRlc3QgIiQoc3RhdCAtZiAtYyAlVCAiJHN0YXRlIikiID0gdG1wZnMKdmFsaWRfbm9uY2UoKSB7'
        'CiAgICB0ZXN0ICIkeyMxfSIgPSAzMiB8fCByZXR1cm4gMQogICAgY2FzZSAiJDEiIGluICpbITAtOWEtZl0qKSBy'
        'ZXR1cm4gMTs7IGVzYWMKfQonJycKICAgIHN0YXJ0dXAgPSBjb21tb24gKyByJycndW1hc2sgMDc3CnJtIC1mIC0t'
        'ICIkc3RhdGUvUkVBRFkiICIkc3RhdGUvU1RBUlQiCm5vbmNlPSQob2QgLUFuIC1OMTYgLXR4MSAvZGV2L3VyYW5k'
        'b20gfCB0ciAtZCAnIFxuJykKdmFsaWRfbm9uY2UgIiRub25jZSIKcHJpbnRmICclc1xuJyAiJG5vbmNlIiA+ICIk'
        'c3RhdGUvU1RBUlQiCmV4ZWMgL3Vzci9zYmluL25naW54IC1nICdkYWVtb24gb2ZmOycKJycnCiAgICBjb250cm9s'
        'ID0gY29tbW9uICsgcicnJ3Rlc3QgIiQjIiAtZ2UgMgpvcGVyYXRpb249JDEKZXhwZWN0ZWQ9JDIKdmFsaWRfbm9u'
        'Y2UgIiRleHBlY3RlZCIKdGVzdCAtZiAiJHN0YXRlL1NUQVJUIiAmJiB0ZXN0ICEgLUwgIiRzdGF0ZS9TVEFSVCIK'
        'dGVzdCAiJChzdGF0IC1jICcldTolZzolYScgIiRzdGF0ZS9TVEFSVCIpIiA9ICcwOjA6NjAwJwp0ZXN0ICIkKGNh'
        'dCAiJHN0YXRlL1NUQVJUIikiID0gIiRleHBlY3RlZCIKY2FzZSAiJG9wZXJhdGlvbiIgaW4KICAgIGNsb3NlKQog'
        'ICAgICAgIHRlc3QgIiQjIiA9IDIKICAgICAgICBybSAtZiAtLSAiJHN0YXRlL1JFQURZIgogICAgICAgIHRlc3Qg'
        'ISAtZSAiJHN0YXRlL1JFQURZIiAmJiB0ZXN0ICEgLUwgIiRzdGF0ZS9SRUFEWSIKICAgICAgICA7OwogICAgb3Bl'
        'bikKICAgICAgICB0ZXN0ICIkIyIgPSAzCiAgICAgICAgZ2VuZXJhdGlvbj0kMwogICAgICAgIHRlc3QgIiR7I2dl'
        'bmVyYXRpb259IiA9IDY0CiAgICAgICAgY2FzZSAiJGdlbmVyYXRpb24iIGluICpbITAtOWEtZl0qKSBleGl0IDE7'
        'OyBlc2FjCiAgICAgICAgaWYgdGVzdCAtZSAiJHN0YXRlL1JFQURZIiB8fCB0ZXN0IC1MICIkc3RhdGUvUkVBRFki'
        'OyB0aGVuCiAgICAgICAgICAgIHRlc3QgLWYgIiRzdGF0ZS9SRUFEWSIgJiYgdGVzdCAhIC1MICIkc3RhdGUvUkVB'
        'RFkiCiAgICAgICAgICAgIHRlc3QgIiQoc3RhdCAtYyAnJXU6JWc6JWEnICIkc3RhdGUvUkVBRFkiKSIgPSAnMDow'
        'OjY0NCcKICAgICAgICBmaQogICAgICAgIHVtYXNrIDA3NwogICAgICAgIHRlbXBvcmFyeT0kKG1rdGVtcCAiJHN0'
        'YXRlLy5SRUFEWS1YWFhYWFgiKQogICAgICAgIHRyYXAgJ3JtIC1mIC0tICIkdGVtcG9yYXJ5IicgRVhJVAogICAg'
        'ICAgIHByaW50ZiAnJXMgJXNcbicgIiRleHBlY3RlZCIgIiRnZW5lcmF0aW9uIiA+ICIkdGVtcG9yYXJ5IgogICAg'
        'ICAgIGNobW9kIDY0NCAiJHRlbXBvcmFyeSIKICAgICAgICBtdiAtZiAtLSAiJHRlbXBvcmFyeSIgIiRzdGF0ZS9S'
        'RUFEWSIKICAgICAgICA7OwogICAgKikgZXhpdCAxOzsKZXNhYwonJycKICAgIHJldHVybiBzdGFydHVwLCBjb250'
        'cm9sCgoKQGRhdGFjbGFzcyhmcm96ZW49VHJ1ZSkKY2xhc3MgUmVhZGluZXNzUHJvb2Y6CiAgICBtYW5pZmVzdDog'
        'c3RyCiAgICBlZGdlX2luc3RhbmNlOiBzdHIKICAgIHN0YXJ0OiBzdHIKICAgIHByaXZhdGVfc21va2Vfb2s6IGJv'
        'b2wKCgpkZWYgb3Blbl9wZXJtaXR0ZWQoKiwgaG9zdF9jbG9zZWQ6IGJvb2wsIG1hbnVhbF9jbG9zZWQ6IGJvb2ws'
        'CiAgICAgICAgICAgICAgICAgICBhY3RpdmF0aW9uX2NvbXBsZXRlOiBib29sLCBtYW5pZmVzdDogc3RyLCBlZGdl'
        'X2luc3RhbmNlOiBzdHIsCiAgICAgICAgICAgICAgICAgICBjdXJyZW50X3N0YXJ0OiBzdHIsIHByb29mOiBPcHRp'
        'b25hbFtSZWFkaW5lc3NQcm9vZl0pIC0+IGJvb2w6CiAgICAiIiJDb25zZXJ2YXRpdmUgcHVyZSBnYXRlIGRlY2lz'
        'aW9uIHVuZGVyIGFscmVhZHkgdmVyaWZpZWQgaG9zdCBhdXRob3JpdHkuCgogICAgVW5rbm93biwgcGFydGlhbCBv'
        'ciBzdGFsZSBldmlkZW5jZSBjYW5ub3QgZ3JhbnQgcmVhZGluZXNzLiBBY3R1YWwgbGlmZWN5Y2xlCiAgICBjb2Rl'
        'IG11c3QgYWNxdWlyZSBleGlzdGluZyBvcGVyYXRpb24gbG9ja3MsIGluZGVwZW5kZW50bHkgYmluZCBzaWduYXR1'
        'cmUsCiAgICBqb3VybmFsLCBlZGdlIHByb2Nlc3Mvc3RhcnQgbm9uY2UsIHNtb2tlIHByb29mIGFuZCBhdG9taWMg'
        'Z2F0ZSBtdXRhdGlvbi4gVGhpcwogICAgcHJlZGljYXRlIGlzIG5vdCBpdHNlbGYgYXV0aGVudGljYXRpb24gb3Ig'
        'YXV0aG9yaXR5IHRvIHdyaXRlIFJFQURZLgogICAgIiIiCiAgICBpZiAoaG9zdF9jbG9zZWQgaXMgbm90IEZhbHNl'
        'IG9yIG1hbnVhbF9jbG9zZWQgaXMgbm90IEZhbHNlCiAgICAgICAgICAgIG9yIGFjdGl2YXRpb25fY29tcGxldGUg'
        'aXMgbm90IFRydWUgb3IgdHlwZShwcm9vZikgaXMgbm90IFJlYWRpbmVzc1Byb29mKToKICAgICAgICByZXR1cm4g'
        'RmFsc2UKICAgIGlmIG5vdCBhbGwodHlwZSh2YWx1ZSkgaXMgc3RyIGFuZCBwYXR0ZXJuLmZ1bGxtYXRjaCh2YWx1'
        'ZSkgZm9yIHZhbHVlLCBwYXR0ZXJuIGluICgKICAgICAgICAobWFuaWZlc3QsIEhFWDY0KSwgKGVkZ2VfaW5zdGFu'
        'Y2UsIEhFWDY0KSwgKGN1cnJlbnRfc3RhcnQsIEhFWDMyKSwKICAgICkpOgogICAgICAgIHJldHVybiBGYWxzZQog'
        'ICAgcmV0dXJuIChwcm9vZi5wcml2YXRlX3Ntb2tlX29rIGlzIFRydWUgYW5kIHR5cGUocHJvb2YubWFuaWZlc3Qp'
        'IGlzIHN0cgogICAgICAgICAgICBhbmQgdHlwZShwcm9vZi5lZGdlX2luc3RhbmNlKSBpcyBzdHIgYW5kIHR5cGUo'
        'cHJvb2Yuc3RhcnQpIGlzIHN0cgogICAgICAgICAgICBhbmQgcHJvb2YubWFuaWZlc3QgPT0gbWFuaWZlc3QgYW5k'
        'IHByb29mLmVkZ2VfaW5zdGFuY2UgPT0gZWRnZV9pbnN0YW5jZQogICAgICAgICAgICBhbmQgcHJvb2Yuc3RhcnQg'
        'PT0gY3VycmVudF9zdGFydCkK'
    ),
    'deploy/site-edge/maintenance.html': (
        'PCFkb2N0eXBlIGh0bWw+CjxodG1sIGxhbmc9InJ1Ij4KPGhlYWQ+CiAgPG1ldGEgY2hhcnNldD0idXRmLTgiPgog'
        'IDxtZXRhIG5hbWU9InZpZXdwb3J0IiBjb250ZW50PSJ3aWR0aD1kZXZpY2Utd2lkdGgsIGluaXRpYWwtc2NhbGU9'
        'MSI+CiAgPG1ldGEgbmFtZT0icm9ib3RzIiBjb250ZW50PSJub2luZGV4LCBub2ZvbGxvdyI+CiAgPHRpdGxlPkhv'
        'bWVDbG91ZCDigJQg0L7QsdGB0LvRg9C20LjQstCw0L3QuNC1PC90aXRsZT4KICA8c3R5bGU+CiAgICA6cm9vdCB7'
        'IGNvbG9yLXNjaGVtZTogZGFyazsgZm9udC1mYW1pbHk6IE1hbnJvcGUsIHVpLXNhbnMtc2VyaWYsIHN5c3RlbS11'
        'aSwgc2Fucy1zZXJpZjsgY29sb3I6ICNmMWYwZTk7IGJhY2tncm91bmQ6ICMxNjE3MTU7IH0KICAgICosICo6OmJl'
        'Zm9yZSwgKjo6YWZ0ZXIgeyBib3gtc2l6aW5nOiBib3JkZXItYm94OyB9CiAgICBib2R5IHsgbWluLWhlaWdodDog'
        'MTAwdmg7IGRpc3BsYXk6IGdyaWQ7IHBsYWNlLWl0ZW1zOiBjZW50ZXI7IG1hcmdpbjogMDsgcGFkZGluZzogMjRw'
        'eDsgfQogICAgbWFpbiB7IHdpZHRoOiBtaW4oMTAwJSwgNDQwcHgpOyBiYWNrZ3JvdW5kOiAjMjAyMTFlOyBib3Jk'
        'ZXI6IDFweCBzb2xpZCAjMzYzODJmOyBib3JkZXItcmFkaXVzOiAyNHB4OyBwYWRkaW5nOiBjbGFtcCgyNHB4LCA3'
        'dncsIDQwcHgpOyB9CiAgICAuYnJhbmQgeyBkaXNwbGF5OiBmbGV4OyBhbGlnbi1pdGVtczogY2VudGVyOyBnYXA6'
        'IDEycHg7IGNvbG9yOiAjOWZiZTYzOyBmb250LXdlaWdodDogNjUwOyBsZXR0ZXItc3BhY2luZzogLS4wMjVlbTsg'
        'fQogICAgLm1hcmsgeyB3aWR0aDogMzZweDsgaGVpZ2h0OiAzNnB4OyBkaXNwbGF5OiBncmlkOyBwbGFjZS1pdGVt'
        'czogY2VudGVyOyB9CiAgICAuc3RhdHVzIHsgZGlzcGxheTogaW5saW5lLWZsZXg7IGdhcDogOHB4OyBhbGlnbi1p'
        'dGVtczogY2VudGVyOyBjb2xvcjogI2U4YzM4OTsgZm9udC1zaXplOiAxM3B4OyBtYXJnaW4tdG9wOiA0MHB4OyB9'
        'CiAgICAuZG90IHsgd2lkdGg6IDhweDsgaGVpZ2h0OiA4cHg7IGJvcmRlci1yYWRpdXM6IDEwMCU7IGJhY2tncm91'
        'bmQ6IGN1cnJlbnRDb2xvcjsgfQogICAgaDEgeyBmb250LXNpemU6IGNsYW1wKDI1cHgsIDZ2dywgMzJweCk7IGxp'
        'bmUtaGVpZ2h0OiAxLjE1OyBsZXR0ZXItc3BhY2luZzogLS4wMzVlbTsgbWFyZ2luOiAxMnB4IDA7IGZvbnQtd2Vp'
        'Z2h0OiA2NTA7IH0KICAgIHAgeyBjb2xvcjogI2MxYzFiNTsgbWFyZ2luOiAwIDAgMjRweDsgbGluZS1oZWlnaHQ6'
        'IDEuNjsgZm9udC1zaXplOiAxNHB4OyB9CiAgICAuYWRtaW4tbGluayB7IGRpc3BsYXk6IGlubGluZS1mbGV4OyBh'
        'bGlnbi1pdGVtczogY2VudGVyOyBtaW4taGVpZ2h0OiA0NHB4OyBtYXJnaW4tdG9wOiA0cHg7IGNvbG9yOiAjOWZi'
        'ZTYzOyB0ZXh0LXVuZGVybGluZS1vZmZzZXQ6IDNweDsgZm9udC1zaXplOiAxM3B4OyB9CiAgICAuYWRtaW4tbGlu'
        'azpmb2N1cy12aXNpYmxlIHsgb3V0bGluZTogMnB4IHNvbGlkICM5ZmJlNjM7IG91dGxpbmUtb2Zmc2V0OiAzcHg7'
        'IH0KICAgIC5oZWxwIHsgcGFkZGluZy10b3A6IDIwcHg7IGJvcmRlci10b3A6IDFweCBzb2xpZCAjMzYzODJmOyBt'
        'YXJnaW4tYm90dG9tOiAwOyBjb2xvcjogI2EzYTU5ODsgZm9udC1zaXplOiAxM3B4OyB9CiAgPC9zdHlsZT4KPC9o'
        'ZWFkPgo8Ym9keT4KICA8bWFpbj4KICAgIDxkaXYgY2xhc3M9ImJyYW5kIj48ZGl2IGNsYXNzPSJtYXJrIiBhcmlh'
        'LWhpZGRlbj0idHJ1ZSI+PHN2ZyB3aWR0aD0iMzYiIGhlaWdodD0iMzYiIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHJl'
        'Y3Qgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiByeD0iNiIgZmlsbD0iIzlmYmU2MyIvPjxwYXRoIGZpbGw9IiMxNzIw'
        'MGQiIGQ9Ik0xNi4yNSAxMGE0LjUgNC41IDAgMCAxIDAgOUg5YTcgNyAwIDEgMSA2LjcxLTl6Ii8+PC9zdmc+PC9k'
        'aXY+SG9tZUNsb3VkPC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJzdGF0dXMiPjxzcGFuIGNsYXNzPSJkb3QiIGFyaWEt'
        'aGlkZGVuPSJ0cnVlIj48L3NwYW4+0JLRgNC10LzQtdC90L3QviDQvdC10LTQvtGB0YLRg9C/0LXQvTwvZGl2Pgog'
        'ICAgPGgxPtCh0LXRgNCy0LjRgSDQvdCwINC+0LHRgdC70YPQttC40LLQsNC90LjQuDwvaDE+CiAgICA8cD7QnNGL'
        'INCy0YDQtdC80LXQvdC90L4g0L/RgNC40L7RgdGC0LDQvdC+0LLQuNC70Lgg0LTQvtGB0YLRg9C/INC6IEhvbWVD'
        'bG91ZC4g0JrQsNC6INGC0L7Qu9GM0LrQviDQvtCx0YHQu9GD0LbQuNCy0LDQvdC40LUg0LfQsNCy0LXRgNGI0LjR'
        'gtGB0Y8sINGB0LXRgNCy0LjRgSDRgdC90L7QstCwINCx0YPQtNC10YIg0LTQvtGB0YLRg9C/0LXQvS48L3A+CiAg'
        'ICA8cCBjbGFzcz0iaGVscCI+0J/QvtC/0YDQvtCx0YPQudGC0LUg0L7QsdC90L7QstC40YLRjCDRjdGC0YMg0YHR'
        'gtGA0LDQvdC40YbRgyDRh9C10YDQtdC3INC80LjQvdGD0YLRgy48L3A+CiAgICA8YSBjbGFzcz0iYWRtaW4tbGlu'
        'ayIgaHJlZj0iL21haW50ZW5hbmNlLWFkbWluIj7QkNC00LzQuNC90LjRgdGC0YDQsNGC0L7RgDog0YPQv9GA0LDQ'
        'stC70LXQvdC40LUg0YDRg9GH0L3Ri9C8INGA0LXQttC40LzQvtC8PC9hPgogIDwvbWFpbj4KPC9ib2R5Pgo8L2h0'
        'bWw+Cg=='
    ),
    'deploy/site-edge/maintenance.json': (
        'eyJjb2RlIjoiU0lURV9NQUlOVEVOQU5DRSIsIm1lc3NhZ2UiOiJTZXJ2aWNlIHRlbXBvcmFyaWx5IHVuYXZhaWxh'
        'YmxlIn0K'
    ),
    'deploy/site-edge/maintenance-admin.html': (
        'PCFkb2N0eXBlIGh0bWw+CjxodG1sIGxhbmc9InJ1Ij4KPGhlYWQ+CiAgPG1ldGEgY2hhcnNldD0idXRmLTgiPgog'
        'IDxtZXRhIG5hbWU9InZpZXdwb3J0IiBjb250ZW50PSJ3aWR0aD1kZXZpY2Utd2lkdGgsIGluaXRpYWwtc2NhbGU9'
        'MSI+CiAgPG1ldGEgbmFtZT0icm9ib3RzIiBjb250ZW50PSJub2luZGV4LCBub2ZvbGxvdyI+CiAgPG1ldGEgbmFt'
        'ZT0icmVmZXJyZXIiIGNvbnRlbnQ9Im5vLXJlZmVycmVyIj4KICA8dGl0bGU+SG9tZUNsb3VkIOKAlCDQt9Cw0LLQ'
        'tdGA0YjQtdC90LjQtSDQvtCx0YHQu9GD0LbQuNCy0LDQvdC40Y88L3RpdGxlPgogIDxzdHlsZT4KICAgIDpyb290'
        'IHsKICAgICAgY29sb3Itc2NoZW1lOiBkYXJrOwogICAgICBmb250LWZhbWlseTogTWFucm9wZSwgdWktc2Fucy1z'
        'ZXJpZiwgc3lzdGVtLXVpLCBzYW5zLXNlcmlmOwogICAgICBjb2xvcjogI2YxZjBlOTsKICAgICAgYmFja2dyb3Vu'
        'ZDogIzE2MTcxNTsKICAgIH0KICAgICosICo6OmJlZm9yZSwgKjo6YWZ0ZXIgeyBib3gtc2l6aW5nOiBib3JkZXIt'
        'Ym94OyB9CiAgICBib2R5IHsgbWluLWhlaWdodDogMTAwdmg7IGRpc3BsYXk6IGdyaWQ7IHBsYWNlLWl0ZW1zOiBj'
        'ZW50ZXI7IG1hcmdpbjogMDsgcGFkZGluZzogMjRweDsgfQogICAgbWFpbiB7CiAgICAgIHdpZHRoOiBtaW4oMTAw'
        'JSwgNDQwcHgpOwogICAgICBiYWNrZ3JvdW5kOiAjMjAyMTFlOwogICAgICBib3JkZXI6IDFweCBzb2xpZCAjMzYz'
        'ODJmOwogICAgICBib3JkZXItcmFkaXVzOiAyNHB4OwogICAgICBwYWRkaW5nOiBjbGFtcCgyNHB4LCA3dncsIDQw'
        'cHgpOwogICAgfQogICAgLmJyYW5kIHsgZGlzcGxheTogZmxleDsgYWxpZ24taXRlbXM6IGNlbnRlcjsgZ2FwOiAx'
        'MnB4OyBjb2xvcjogIzlmYmU2MzsgZm9udC13ZWlnaHQ6IDY1MDsgbGV0dGVyLXNwYWNpbmc6IC0uMDI1ZW07IH0K'
        'ICAgIC5tYXJrIHsgd2lkdGg6IDM2cHg7IGhlaWdodDogMzZweDsgZGlzcGxheTogZ3JpZDsgcGxhY2UtaXRlbXM6'
        'IGNlbnRlcjsgZmxleDogbm9uZTsgfQogICAgLnN0YXR1cyB7IGRpc3BsYXk6IGZsZXg7IGdhcDogOHB4OyBhbGln'
        'bi1pdGVtczogY2VudGVyOyBjb2xvcjogI2U4YzM4OTsgZm9udC1zaXplOiAxM3B4OyBtYXJnaW4tdG9wOiAzMnB4'
        'OyB9CiAgICAuZG90IHsgd2lkdGg6IDhweDsgaGVpZ2h0OiA4cHg7IGJvcmRlci1yYWRpdXM6IDEwMCU7IGJhY2tn'
        'cm91bmQ6IGN1cnJlbnRDb2xvcjsgZmxleDogbm9uZTsgfQogICAgaDEgeyBmb250LXNpemU6IGNsYW1wKDI1cHgs'
        'IDZ2dywgMzJweCk7IGxpbmUtaGVpZ2h0OiAxLjE1OyBsZXR0ZXItc3BhY2luZzogLS4wMzVlbTsgbWFyZ2luOiAx'
        'MnB4IDA7IGZvbnQtd2VpZ2h0OiA2NTA7IH0KICAgIHAgeyBjb2xvcjogI2MxYzFiNTsgbWFyZ2luOiAwIDAgMjRw'
        'eDsgbGluZS1oZWlnaHQ6IDEuNjsgZm9udC1zaXplOiAxNHB4OyB9CiAgICBmaWVsZHNldCB7IGRpc3BsYXk6IGdy'
        'aWQ7IGdhcDogMTZweDsgYm9yZGVyOiAwOyBwYWRkaW5nOiAwOyBtYXJnaW46IDA7IG1pbi13aWR0aDogMDsgfQog'
        'ICAgbGFiZWwgeyBkaXNwbGF5OiBibG9jazsgbWFyZ2luLWJvdHRvbTogNnB4OyBmb250LXNpemU6IDEzcHg7IGZv'
        'bnQtd2VpZ2h0OiA2MDA7IH0KICAgIGlucHV0LCBidXR0b24geyBmb250OiBpbmhlcml0OyB3aWR0aDogMTAwJTsg'
        'bWluLWhlaWdodDogNDRweDsgYm9yZGVyLXJhZGl1czogOHB4OyB9CiAgICBpbnB1dCB7IGJhY2tncm91bmQ6ICMx'
        'NjE3MTU7IGNvbG9yOiAjZjFmMGU5OyBib3JkZXI6IDFweCBzb2xpZCAjNzg3YzY3OyBwYWRkaW5nOiAxMHB4IDEy'
        'cHg7IH0KICAgIGJ1dHRvbiB7IGJvcmRlcjogMXB4IHNvbGlkICM5ZmJlNjM7IGJhY2tncm91bmQ6ICM5ZmJlNjM7'
        'IGNvbG9yOiAjMTcyMDBkOyBmb250LXdlaWdodDogNzAwOyBwYWRkaW5nOiAxMHB4IDEycHg7IGN1cnNvcjogcG9p'
        'bnRlcjsgfQogICAgYnV0dG9uOmhvdmVyOm5vdCg6ZGlzYWJsZWQpIHsgYmFja2dyb3VuZDogI2IwY2M3ZDsgYm9y'
        'ZGVyLWNvbG9yOiAjYjBjYzdkOyB9CiAgICBmaWVsZHNldDpkaXNhYmxlZCBpbnB1dCB7IG9wYWNpdHk6IC43OyB9'
        'CiAgICBidXR0b246ZGlzYWJsZWQgeyBvcGFjaXR5OiAuNzsgY3Vyc29yOiB3YWl0OyB9CiAgICA6Zm9jdXMtdmlz'
        'aWJsZSB7IG91dGxpbmU6IDJweCBzb2xpZCAjOWZiZTYzOyBvdXRsaW5lLW9mZnNldDogM3B4OyB9CiAgICAuZmVl'
        'ZGJhY2sgeyBtaW4taGVpZ2h0OiA0NHB4OyBtYXJnaW46IDE2cHggMDsgZm9udC1zaXplOiAxM3B4OyBjb2xvcjog'
        'I2EzYTU5ODsgfQogICAgLmZlZWRiYWNrW2RhdGEtc3RhdGU9ImVycm9yIl0geyBjb2xvcjogI2U4YzM4OTsgfQog'
        'ICAgLmZlZWRiYWNrW2RhdGEtc3RhdGU9ImRvbmUiXSB7IGNvbG9yOiAjOWZiZTYzOyB9CiAgICAuaGVscCB7IHBh'
        'ZGRpbmctdG9wOiAxNnB4OyBib3JkZXItdG9wOiAxcHggc29saWQgIzM2MzgyZjsgbWFyZ2luLWJvdHRvbTogMDsg'
        'Y29sb3I6ICNhM2E1OTg7IGZvbnQtc2l6ZTogMTNweDsgfQogICAgYSB7IGNvbG9yOiAjOWZiZTYzOyB0ZXh0LXVu'
        'ZGVybGluZS1vZmZzZXQ6IDNweDsgfQogICAgQG1lZGlhIChtYXgtd2lkdGg6IDM2MHB4KSB7CiAgICAgIGJvZHkg'
        'eyBwYWRkaW5nOiAxNnB4OyB9CiAgICAgIG1haW4geyBwYWRkaW5nOiAyMHB4OyB9CiAgICB9CiAgPC9zdHlsZT4K'
        'PC9oZWFkPgo8Ym9keT4KICA8bWFpbj4KICAgIDxkaXYgY2xhc3M9ImJyYW5kIj48ZGl2IGNsYXNzPSJtYXJrIiBh'
        'cmlhLWhpZGRlbj0idHJ1ZSI+PHN2ZyB3aWR0aD0iMzYiIGhlaWdodD0iMzYiIHZpZXdCb3g9IjAgMCAyNCAyNCI+'
        'PHJlY3Qgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiByeD0iNiIgZmlsbD0iIzlmYmU2MyIvPjxwYXRoIGZpbGw9IiMx'
        'NzIwMGQiIGQ9Ik0xNi4yNSAxMGE0LjUgNC41IDAgMCAxIDAgOUg5YTcgNyAwIDEgMSA2LjcxLTl6Ii8+PC9zdmc+'
        'PC9kaXY+SG9tZUNsb3VkPC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJzdGF0dXMiPjxzcGFuIGNsYXNzPSJkb3QiIGFy'
        'aWEtaGlkZGVuPSJ0cnVlIj48L3NwYW4+0KDRg9GH0L3QvtC1INC+0LHRgdC70YPQttC40LLQsNC90LjQtSDCtyDQ'
        'kNC00LzQuNC90LjRgdGC0YDQsNGC0L7RgDwvZGl2PgogICAgPGgxPtCS0LXRgNC90YPRgtGMINC00L7RgdGC0YPQ'
        'vzwvaDE+CiAgICA8cCBpZD0iZGVzY3JpcHRpb24iPtCS0L7QudC00LjRgtC1INC/0L7QtCDRg9GH0ZHRgtC90L7Q'
        'uSDQt9Cw0L/QuNGB0YzRjiDQsNC00LzQuNC90LjRgdGC0YDQsNGC0L7RgNCwLCDRh9GC0L7QsdGLINC30LDQstC1'
        '0YDRiNC40YLRjCDRgNGD0YfQvdC+0LUg0L7QsdGB0LvRg9C20LjQstCw0L3QuNC1INC4INGB0L3QvtCy0LAg0L7R'
        'gtC60YDRi9GC0Ywg0LTQvtGB0YLRg9C/INC6IEhvbWVDbG91ZC48L3A+CiAgICA8Zm9ybSBtZXRob2Q9InBvc3Qi'
        'IGFjdGlvbj0iL21haW50ZW5hbmNlLWFkbWluIiBhcmlhLWRlc2NyaWJlZGJ5PSJkZXNjcmlwdGlvbiI+CiAgICAg'
        'IDxmaWVsZHNldCBpZD0iZmllbGRzIiBkaXNhYmxlZD4KICAgICAgICA8ZGl2PgogICAgICAgICAgPGxhYmVsIGZv'
        'cj0iZW1haWwiPtCt0LvQtdC60YLRgNC+0L3QvdCw0Y8g0L/QvtGH0YLQsDwvbGFiZWw+CiAgICAgICAgICA8aW5w'
        'dXQgaWQ9ImVtYWlsIiBuYW1lPSJlbWFpbCIgdHlwZT0iZW1haWwiIGF1dG9jb21wbGV0ZT0idXNlcm5hbWUiIGF1'
        'dG9jYXBpdGFsaXplPSJub25lIiBzcGVsbGNoZWNrPSJmYWxzZSIgbWF4bGVuZ3RoPSIyNTUiIHJlcXVpcmVkPgog'
        'ICAgICAgIDwvZGl2PgogICAgICAgIDxkaXY+CiAgICAgICAgICA8bGFiZWwgZm9yPSJwYXNzd29yZCI+0J/QsNGA'
        '0L7Qu9GMPC9sYWJlbD4KICAgICAgICAgIDxpbnB1dCBpZD0icGFzc3dvcmQiIG5hbWU9InBhc3N3b3JkIiB0eXBl'
        'PSJwYXNzd29yZCIgYXV0b2NvbXBsZXRlPSJjdXJyZW50LXBhc3N3b3JkIiByZXF1aXJlZD4KICAgICAgICA8L2Rp'
        'dj4KICAgICAgICA8YnV0dG9uIHR5cGU9InN1Ym1pdCI+0JfQsNCy0LXRgNGI0LjRgtGMINGA0YPRh9C90L7QtSDQ'
        'vtCx0YHQu9GD0LbQuNCy0LDQvdC40LU8L2J1dHRvbj4KICAgICAgPC9maWVsZHNldD4KICAgIDwvZm9ybT4KICAg'
        'IDxwIGlkPSJmZWVkYmFjayIgY2xhc3M9ImZlZWRiYWNrIiByb2xlPSJzdGF0dXMiIGFyaWEtbGl2ZT0icG9saXRl'
        'IiBhcmlhLWF0b21pYz0idHJ1ZSI+0JTQu9GPINC30LDQstC10YDRiNC10L3QuNGPINC90YPQttC90Ysg0L/RgNCw'
        '0LLQsCDQsNC00LzQuNC90LjRgdGC0YDQsNGC0L7RgNCwLjwvcD4KICAgIDxub3NjcmlwdD48cD7QlNC70Y8g0YPQ'
        'v9GA0LDQstC70LXQvdC40Y8g0L7QsdGB0LvRg9C20LjQstCw0L3QuNC10Lwg0YLRgNC10LHRg9C10YLRgdGPIEph'
        'dmFTY3JpcHQuPC9wPjwvbm9zY3JpcHQ+CiAgICA8cCBjbGFzcz0iaGVscCI+0JDQstGC0L7QvNCw0YLQuNGH0LXR'
        'gdC60L7QtSDQvtCx0YHQu9GD0LbQuNCy0LDQvdC40LUg0LfQsNCy0LXRgNGI0LDQtdGCINGB0LDQvCDRgdC10YDQ'
        'stC10YAuIDxhIGhyZWY9Ii8iPtCd0LDQt9Cw0LQg0LogSG9tZUNsb3VkPC9hPjwvcD4KICA8L21haW4+CiAgPHNj'
        'cmlwdD4KICAgICgoKSA9PiB7CiAgICAgICd1c2Ugc3RyaWN0JzsKICAgICAgY29uc3QgZm9ybSA9IGRvY3VtZW50'
        'LnF1ZXJ5U2VsZWN0b3IoJ2Zvcm0nKTsKICAgICAgY29uc3QgZmllbGRzID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5'
        'SWQoJ2ZpZWxkcycpOwogICAgICBjb25zdCBlbWFpbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdlbWFpbCcp'
        'OwogICAgICBjb25zdCBwYXNzd29yZCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdwYXNzd29yZCcpOwogICAg'
        'ICBjb25zdCBmZWVkYmFjayA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdmZWVkYmFjaycpOwogICAgICBsZXQg'
        'YnVzeSA9IGZhbHNlOwoKICAgICAgZnVuY3Rpb24gc3RhdHVzKG1lc3NhZ2UsIHN0YXRlKSB7CiAgICAgICAgZmVl'
        'ZGJhY2sudGV4dENvbnRlbnQgPSBtZXNzYWdlOwogICAgICAgIGZlZWRiYWNrLmRhdGFzZXQuc3RhdGUgPSBzdGF0'
        'ZTsKICAgICAgfQoKICAgICAgZnVuY3Rpb24gZmFpbHVyZShzdGF0dXNDb2RlKSB7CiAgICAgICAgaWYgKHN0YXR1'
        'c0NvZGUgPT09IDQwMSB8fCBzdGF0dXNDb2RlID09PSA0MDMpIHsKICAgICAgICAgIHJldHVybiAn0J3QtSDRg9C0'
        '0LDQu9C+0YHRjCDQv9C+0LTRgtCy0LXRgNC00LjRgtGMINC/0YDQsNCy0LAg0LDQtNC80LjQvdC40YHRgtGA0LDR'
        'gtC+0YDQsC4g0J/RgNC+0LLQtdGA0YzRgtC1INGD0YfRkdGC0L3Ri9C1INC00LDQvdC90YvQtS4nOwogICAgICAg'
        'IH0KICAgICAgICBpZiAoc3RhdHVzQ29kZSA9PT0gNDA5KSB7CiAgICAgICAgICByZXR1cm4gJ9Ch0LXRgNCy0LXR'
        'gCDQstGL0L/QvtC70L3Rj9C10YIg0LTRgNGD0LPRg9GOINC+0L/QtdGA0LDRhtC40Y4uINCf0L7Qv9GA0L7QsdGD'
        '0LnRgtC1INC10YnRkSDRgNCw0Lcg0YfQtdGA0LXQtyDQvNC40L3Rg9GC0YMuJzsKICAgICAgICB9CiAgICAgICAg'
        'aWYgKHN0YXR1c0NvZGUgPT09IDUwMyB8fCBzdGF0dXNDb2RlID09PSA1MDIgfHwgc3RhdHVzQ29kZSA9PT0gNTA0'
        'KSB7CiAgICAgICAgICByZXR1cm4gJ9Cj0L/RgNCw0LLQu9C10L3QuNC1INCy0YDQtdC80LXQvdC90L4g0L3QtdC0'
        '0L7RgdGC0YPQv9C90L4uINCU0L7QttC00LjRgtC10YHRjCDQt9Cw0LLQtdGA0YjQtdC90LjRjyDQsNCy0YLQvtC8'
        '0LDRgtC40YfQtdGB0LrQvtCz0L4g0L7QsdGB0LvRg9C20LjQstCw0L3QuNGPLic7CiAgICAgICAgfQogICAgICAg'
        'IGlmIChzdGF0dXNDb2RlID09PSAnbmV0d29yaycpIHsKICAgICAgICAgIHJldHVybiAn0J3QtdGCINGB0LLRj9C3'
        '0Lgg0YEg0YHQtdGA0LLQtdGA0L7QvC4g0J/RgNC+0LLQtdGA0YzRgtC1INGB0L7QtdC00LjQvdC10L3QuNC1INC4'
        'INC/0L7Qv9GA0L7QsdGD0LnRgtC1INC10YnRkSDRgNCw0LcuJzsKICAgICAgICB9CiAgICAgICAgcmV0dXJuICfQ'
        'ndC1INGD0LTQsNC70L7RgdGMINC/0L7QtNGC0LLQtdGA0LTQuNGC0Ywg0LfQsNCy0LXRgNGI0LXQvdC40LUg0L7Q'
        'sdGB0LvRg9C20LjQstCw0L3QuNGPLiDQn9C+0L/RgNC+0LHRg9C50YLQtSDQtdGJ0ZEg0YDQsNC3Lic7CiAgICAg'
        'IH0KCiAgICAgIGFzeW5jIGZ1bmN0aW9uIHJlcXVlc3QodXJsLCBtZXRob2QsIGJvZHksIHRva2VuLCB0aW1lb3V0'
        'KSB7CiAgICAgICAgY29uc3QgY29udHJvbGxlciA9IG5ldyBBYm9ydENvbnRyb2xsZXIoKTsKICAgICAgICBjb25z'
        'dCB0aW1lciA9IHNldFRpbWVvdXQoKCkgPT4gY29udHJvbGxlci5hYm9ydCgpLCB0aW1lb3V0KTsKICAgICAgICB0'
        'cnkgewogICAgICAgICAgY29uc3QgaGVhZGVycyA9IHsgJ0NvbnRlbnQtVHlwZSc6ICdhcHBsaWNhdGlvbi9qc29u'
        'JywgJ0FjY2VwdCc6ICdhcHBsaWNhdGlvbi9qc29uJyB9OwogICAgICAgICAgaWYgKHRva2VuKSBoZWFkZXJzLkF1'
        'dGhvcml6YXRpb24gPSAnQmVhcmVyICcgKyB0b2tlbjsKICAgICAgICAgIGxldCByZXNwb25zZTsKICAgICAgICAg'
        'IHRyeSB7CiAgICAgICAgICAgIHJlc3BvbnNlID0gYXdhaXQgZmV0Y2godXJsLCB7CiAgICAgICAgICAgICAgbWV0'
        'aG9kLCBoZWFkZXJzLCBib2R5OiBKU09OLnN0cmluZ2lmeShib2R5KSwgbW9kZTogJ3NhbWUtb3JpZ2luJywKICAg'
        'ICAgICAgICAgICBjcmVkZW50aWFsczogJ29taXQnLCBjYWNoZTogJ25vLXN0b3JlJywgcmVkaXJlY3Q6ICdlcnJv'
        'cicsCiAgICAgICAgICAgICAgcmVmZXJyZXJQb2xpY3k6ICduby1yZWZlcnJlcicsIHNpZ25hbDogY29udHJvbGxl'
        'ci5zaWduYWwKICAgICAgICAgICAgfSk7CiAgICAgICAgICB9IGNhdGNoIHsKICAgICAgICAgICAgdGhyb3cgeyBz'
        'dGF0dXM6ICduZXR3b3JrJyB9OwogICAgICAgICAgfQogICAgICAgICAgaWYgKCFyZXNwb25zZS5vaykgdGhyb3cg'
        'eyBzdGF0dXM6IHJlc3BvbnNlLnN0YXR1cyB9OwogICAgICAgICAgbGV0IHZhbHVlOwogICAgICAgICAgdHJ5IHsK'
        'ICAgICAgICAgICAgdmFsdWUgPSBhd2FpdCByZXNwb25zZS5qc29uKCk7CiAgICAgICAgICB9IGNhdGNoIHsKICAg'
        'ICAgICAgICAgdGhyb3cgeyBzdGF0dXM6ICdyZXNwb25zZScgfTsKICAgICAgICAgIH0KICAgICAgICAgIGlmICgh'
        'dmFsdWUgfHwgdmFsdWUuc3VjY2VzcyAhPT0gdHJ1ZSB8fCAhdmFsdWUuZGF0YSB8fAogICAgICAgICAgICAgIHR5'
        'cGVvZiB2YWx1ZS5kYXRhICE9PSAnb2JqZWN0JyB8fCBBcnJheS5pc0FycmF5KHZhbHVlLmRhdGEpKSB7CiAgICAg'
        'ICAgICAgIHRocm93IHsgc3RhdHVzOiAncmVzcG9uc2UnIH07CiAgICAgICAgICB9CiAgICAgICAgICByZXR1cm4g'
        'dmFsdWUuZGF0YTsKICAgICAgICB9IGZpbmFsbHkgewogICAgICAgICAgY2xlYXJUaW1lb3V0KHRpbWVyKTsKICAg'
        'ICAgICB9CiAgICAgIH0KCiAgICAgIGNvbnN0IHNhZmVUb2tlbiA9IHZhbHVlID0+IHR5cGVvZiB2YWx1ZSA9PT0g'
        'J3N0cmluZycgJiYKICAgICAgICB2YWx1ZS5sZW5ndGggPiAwICYmIHZhbHVlLmxlbmd0aCA8PSAxMDI0ICYmIC9e'
        'W0EtWmEtejAtOS5ffi1dKyQvLnRlc3QodmFsdWUpOwoKICAgICAgZm9ybS5hZGRFdmVudExpc3RlbmVyKCdzdWJt'
        'aXQnLCBhc3luYyBldmVudCA9PiB7CiAgICAgICAgZXZlbnQucHJldmVudERlZmF1bHQoKTsKICAgICAgICBpZiAo'
        'YnVzeSkgcmV0dXJuOwogICAgICAgIGJ1c3kgPSB0cnVlOwogICAgICAgIGZpZWxkcy5kaXNhYmxlZCA9IHRydWU7'
        'CiAgICAgICAgZm9ybS5zZXRBdHRyaWJ1dGUoJ2FyaWEtYnVzeScsICd0cnVlJyk7CiAgICAgICAgbGV0IGxvZ2lu'
        'ID0geyBlbWFpbDogZW1haWwudmFsdWUudHJpbSgpLCBwYXNzd29yZDogcGFzc3dvcmQudmFsdWUgfTsKICAgICAg'
        'ICBwYXNzd29yZC52YWx1ZSA9ICcnOwogICAgICAgIGxldCBzZXNzaW9uID0gbnVsbCwgcmVzdG9yZWQgPSBmYWxz'
        'ZSwgcHJvYmxlbSA9ICdyZXNwb25zZSc7CgogICAgICAgIHRyeSB7CiAgICAgICAgICBzdGF0dXMoJ9Cf0YDQvtCy'
        '0LXRgNGP0LXQvCDRg9GH0ZHRgtC90YPRjiDQt9Cw0L/QuNGB0YzigKYnLCAncGVuZGluZycpOwogICAgICAgICAg'
        'Y29uc3QgYXV0aCA9IGF3YWl0IHJlcXVlc3QoJy9hcGkvdjEvYXV0aC9sb2dpbicsICdQT1NUJywgbG9naW4sIG51'
        'bGwsIDE1MDAwKTsKICAgICAgICAgIGxvZ2luID0gbnVsbDsKICAgICAgICAgIGlmICghc2FmZVRva2VuKGF1dGgu'
        'YWNjZXNzVG9rZW4pIHx8ICFzYWZlVG9rZW4oYXV0aC5yZWZyZXNoVG9rZW4pKSB7CiAgICAgICAgICAgIHRocm93'
        'IHsgc3RhdHVzOiAncmVzcG9uc2UnIH07CiAgICAgICAgICB9CiAgICAgICAgICBzZXNzaW9uID0geyBhY2Nlc3NU'
        'b2tlbjogYXV0aC5hY2Nlc3NUb2tlbiwgcmVmcmVzaFRva2VuOiBhdXRoLnJlZnJlc2hUb2tlbiB9OwogICAgICAg'
        'ICAgc3RhdHVzKCfQl9Cw0LLQtdGA0YjQsNC10Lwg0YDRg9GH0L3QvtC1INC+0LHRgdC70YPQttC40LLQsNC90LjQ'
        'teKApicsICdwZW5kaW5nJyk7CiAgICAgICAgICBjb25zdCByZXN1bHQgPSBhd2FpdCByZXF1ZXN0KCcvYXBpL3Yx'
        'L2FkbWluL3NpdGUtbWFpbnRlbmFuY2UnLCAnUFVUJywKICAgICAgICAgICAgeyBjbG9zZWQ6IGZhbHNlIH0sIHNl'
        'c3Npb24uYWNjZXNzVG9rZW4sIDMwMDAwKTsKICAgICAgICAgIGlmIChyZXN1bHQuY2xvc2VkICE9PSBmYWxzZSkg'
        'dGhyb3cgeyBzdGF0dXM6ICdyZXNwb25zZScgfTsKICAgICAgICAgIHJlc3RvcmVkID0gdHJ1ZTsKICAgICAgICB9'
        'IGNhdGNoIChlcnJvcikgewogICAgICAgICAgcHJvYmxlbSA9IGVycm9yICYmIGVycm9yLnN0YXR1czsKICAgICAg'
        'ICB9IGZpbmFsbHkgewogICAgICAgICAgbG9naW4gPSBudWxsOwogICAgICAgICAgcGFzc3dvcmQudmFsdWUgPSAn'
        'JzsKICAgICAgICAgIGlmIChzZXNzaW9uKSB7CiAgICAgICAgICAgIHRyeSB7CiAgICAgICAgICAgICAgYXdhaXQg'
        'cmVxdWVzdCgnL2FwaS92MS9hdXRoL2xvZ291dCcsICdQT1NUJywKICAgICAgICAgICAgICAgIHsgcmVmcmVzaFRv'
        'a2VuOiBzZXNzaW9uLnJlZnJlc2hUb2tlbiB9LCBzZXNzaW9uLmFjY2Vzc1Rva2VuLCA1MDAwKTsKICAgICAgICAg'
        'ICAgfSBjYXRjaCB7CiAgICAgICAgICAgICAgLy8gQmVzdCBlZmZvcnQ6IHRoZSB0ZW1wb3JhcnkgdG9rZW5zIGFy'
        'ZSBuZXZlciBwZXJzaXN0ZWQgaGVyZS4KICAgICAgICAgICAgfQogICAgICAgICAgICBzZXNzaW9uID0gbnVsbDsK'
        'ICAgICAgICAgIH0KICAgICAgICAgIGZvcm0ucmVtb3ZlQXR0cmlidXRlKCdhcmlhLWJ1c3knKTsKICAgICAgICB9'
        'CgogICAgICAgIGlmIChyZXN0b3JlZCkgewogICAgICAgICAgc3RhdHVzKCfQoNGD0YfQvdC+0LUg0L7QsdGB0LvR'
        'g9C20LjQstCw0L3QuNC1INC30LDQstC10YDRiNC10L3Qvi4g0J7RgtC60YDRi9Cy0LDQtdC8IEhvbWVDbG91ZOKA'
        'picsICdkb25lJyk7CiAgICAgICAgICB3aW5kb3cubG9jYXRpb24ucmVwbGFjZSgnLycpOwogICAgICAgICAgcmV0'
        'dXJuOwogICAgICAgIH0KCiAgICAgICAgYnVzeSA9IGZhbHNlOwogICAgICAgIGZpZWxkcy5kaXNhYmxlZCA9IGZh'
        'bHNlOwogICAgICAgIHN0YXR1cyhmYWlsdXJlKHByb2JsZW0pLCAnZXJyb3InKTsKICAgICAgICBwYXNzd29yZC5m'
        'b2N1cygpOwogICAgICB9KTsKCiAgICAgIC8vIFRoZSBmb3JtIHN0YXJ0cyBkaXNhYmxlZDogc2NyaXB0LWZyZWUg'
        'bmF2aWdhdGlvbiBjYW5ub3Qgc3VibWl0CiAgICAgIC8vIGNyZWRlbnRpYWxzLCBhbmQgdGhlIGhhbmRsZXIgaXMg'
        'aW5zdGFsbGVkIGJlZm9yZSBlbmFibGluZyBpbnB1dHMuCiAgICAgIGZpZWxkcy5kaXNhYmxlZCA9IGZhbHNlOwog'
        'ICAgfSkoKTsKICA8L3NjcmlwdD4KPC9ib2R5Pgo8L2h0bWw+Cg=='
    ),
}
# END GENERATED SITE EDGE CAPSULE


def site_edge_signed_ingress_artifact(lock):
    if lock.get('format') == 'homecloud-test-bundle-v1':
        runtime = lock.get('runtime')
    else:
        require(lock.get('format') == 'homecloud-ci-candidate-v1',
                'unsupported signed site edge channel')
        qualified = lock.get('production_qualification')
        require(type(qualified) is dict, 'site edge release qualification missing')
        runtime = qualified.get('runtime')
    require(type(runtime) is dict and type(runtime.get('ingress')) is dict,
            'signed site edge ingress artifact missing')
    return runtime['ingress']


def site_edge_manifest_descriptor(value, platform_digest):
    """Canonical proof of one OCI manifest selected by the local engine."""
    require(type(value) is dict and value.get('digest')==platform_digest
            and type(platform_digest) is str and DIGEST.fullmatch(platform_digest)
            and value.get('mediaType') in OCI_MANIFEST_TYPES
            and type(value.get('size')) is int and 0<value['size']<=MAX_BODY
            and type(value.get('platform')) is dict
            and value['platform'].get('os')=='linux'
            and value['platform'].get('architecture')=='amd64',
            'site edge container manifest differs from signed qualification')
    return {'digest':platform_digest,'mediaType':value['mediaType'],'size':value['size'],
            'platform':{'os':'linux','architecture':'amd64'}}


def site_edge_signed_ingress(lock, reference, image_id, *, manifest_descriptor=None):
    """Bind enrollment to specifically signed ingress artifact and assets.

    Classic Docker exposes the signed configuration Id. A containerd store
    can instead expose the signed platform manifest Id. That path requires
    durable canonical descriptor evidence captured from both local image and
    container, never a digest-only fallback. All callers still verify the
    exact signed capsule independently.
    """
    sources = lock.get('source_files')
    require(type(sources) is dict and all(
        type(sources.get(path)) is str and HASH.fullmatch(sources[path])
        for path in SITE_EDGE_ENROLLMENT_ASSETS), 'site edge assets not signed')
    ingress=site_edge_signed_ingress_artifact(lock)
    platform_digest = ingress.get('platform_digest')
    config_digest = ingress.get('config_digest')
    require(type(platform_digest) is str and DIGEST.fullmatch(platform_digest)
            and type(config_digest) is str and DIGEST.fullmatch(config_digest)
            and reference == SITE_EDGE_INGRESS_REPOSITORY + '@' + platform_digest,
            'site edge ingress differs from signed qualification')
    if lock['format'] == 'homecloud-test-bundle-v1':
        require(ingress.get('reference') == reference, 'site edge TEST artifact differs')
    if manifest_descriptor is not None:
        require(site_edge_manifest_descriptor(manifest_descriptor,platform_digest)==manifest_descriptor,
                'site edge retained manifest descriptor not canonical')
    require(image_id==config_digest or (image_id==platform_digest and manifest_descriptor is not None),
            'site edge ingress differs from signed qualification')
    return {path: sources[path] for path in SITE_EDGE_ENROLLMENT_ASSETS}


def verify_site_edge_ingress_image_identity(lock, reference, image_id, container, image):
    """Use the existing installer image verifier plus actual container evidence.

    Docker 29/containerd may report the manifest digest for Image and Id. The
    exact signed reference is resolved locally, its RepoDigests/descriptor
    matched to that reference, and the actual container descriptor must bind
    the very same linux/amd64 OCI manifest. Classic config-id proof remains.
    """
    artifact=site_edge_signed_ingress_artifact(lock)
    check_image_qualification(image,artifact)
    require(type(container) is dict and type(container.get('Config')) is dict
            and container['Config'].get('Image')==reference
            and container.get('Image')==image_id==image.get('Id'),
            'site edge image reference or runtime identity changed')
    platform=artifact['platform_digest'];configuration=artifact['config_digest']
    observed=container.get('ImageManifestDescriptor');local=image.get('Descriptor')
    needed=image_id==platform and image_id!=configuration
    observed_descriptor=site_edge_manifest_descriptor(observed,platform) if observed is not None else None
    descriptor=None
    if needed or (observed is not None and local is not None):
        require(observed_descriptor is not None,'site edge actual container manifest descriptor missing')
        descriptor=observed_descriptor
        require(type(local) is dict and all(local.get(key)==descriptor[key] for key in ('digest','mediaType','size')),
                'site edge local image manifest differs from container')
        require(type(image.get('RepoDigests')) is list and reference in image['RepoDigests'],
                'site edge local repository digest differs from signed reference')
    site_edge_signed_ingress(lock,reference,image_id,manifest_descriptor=descriptor)
    return descriptor


def observe_site_edge_ingress_identity(config,deps,lock,reference,container_id,image_id):
    artifact=site_edge_signed_ingress_artifact(lock)
    require(type(artifact.get('platform_digest')) is str and DIGEST.fullmatch(artifact['platform_digest'])
            and reference==SITE_EDGE_INGRESS_REPOSITORY+'@'+artifact['platform_digest'],
            'unqualified site edge local image reference')
    require(type(container_id) is str and HASH.fullmatch(container_id),'invalid site edge ingress container identity')
    container=json.loads(check_output(config,deps,docker_prefix(config)+[
        'container','inspect','--format','{{json .}}',container_id]),object_pairs_hook=unique_upload_json)
    require(type(container) is dict and container.get('Id')==container_id,'site edge ingress container changed')
    image=inspect_candidate_image(config,deps,reference)
    return verify_site_edge_ingress_image_identity(lock,reference,image_id,container,image)


def verify_site_edge_container_manifest_descriptor(container, expected):
    if expected is not None:
        require(site_edge_manifest_descriptor(container.get('ImageManifestDescriptor'),expected['digest'])==expected,
                'site edge actual container manifest descriptor changed')


def verify_site_edge_asset_bytes(signed_hashes, assets):
    """The enrollment controller may materialize only exact signed bytes.

    This is still not authority to write a profile or run a command. It avoids
    trusting a mutable local file or an unexpected file extracted from an image.
    """
    required = set(SITE_EDGE_ENROLLMENT_ASSETS)
    require(type(signed_hashes) is dict and type(assets) is dict
            and set(signed_hashes) == set(assets) == required,
            'site edge asset set differs from signed qualification')
    for path in SITE_EDGE_ENROLLMENT_ASSETS:
        expected = signed_hashes[path]
        payload = assets[path]
        require(type(expected) is str and HASH.fullmatch(expected)
                and type(payload) is bytes and 0 < len(payload) <= 65536
                and hashlib.sha256(payload).hexdigest() == expected,
                'site edge asset differs from signed qualification')


def site_edge_embedded_capsule(signed_hashes):
    """Use only bytes already inside this verified signed worker generation."""
    require(set(SITE_EDGE_EMBEDDED_B64) == set(SITE_EDGE_ENROLLMENT_ASSETS),
            'incomplete embedded site edge capsule')
    try:
        assets = {path: base64.b64decode(encoded, validate=True)
                  for path, encoded in SITE_EDGE_EMBEDDED_B64.items()}
    except (ValueError, TypeError) as error:
        raise Refusal('invalid embedded site edge capsule') from error
    verify_site_edge_asset_bytes(signed_hashes, assets)
    return assets


def site_edge_asset_mode(path):
    # Static documents can be mounted individually read-only into nginx; the
    # root-owned capsule directory remains 0700 and the Python source 0600.
    return 0o600 if path.endswith('.py') else 0o644


def verify_site_edge_capsule_layout(directory, signed_hashes):
    verify_deployment_directory(directory, evidence=True)
    require(directory.lstat().st_gid == ROOT_GID, 'unsafe site edge capsule owner')
    require({p.name for p in directory.iterdir()} == {
        Path(path).name for path in SITE_EDGE_ENROLLMENT_ASSETS},
        'unexpected site edge capsule layout')
    assets = {}
    for path in SITE_EDGE_ENROLLMENT_ASSETS:
        local = directory / Path(path).name
        require(local.lstat().st_gid == ROOT_GID, 'unsafe site edge capsule file owner')
        assets[path] = read_deployment_file(local, site_edge_asset_mode(path))
    verify_site_edge_asset_bytes(signed_hashes, assets)
    return assets


def ensure_site_edge_private_directory(path):
    verify_deployment_parents(path)
    path.mkdir(mode=0o700, exist_ok=True)
    verify_deployment_directory(path, evidence=True)
    require(path.lstat().st_gid == ROOT_GID, 'unsafe site edge materialization directory owner')
    fsync_dir(path.parent)


def materialize_site_edge_capsule(config, deps, lock_fds, proof):
    """Publish immutable exact bytes outside the legacy signed-app layout.

    This is not a port or Docker operation. A failed stage leaves old serving
    topology untouched. Existing generation bytes must be exact or we refuse;
    never repair a corrupt published capsule by overwriting its live files.
    """
    require(os.geteuid() == ROOT_UID, 'site edge materialization requires root')
    verify_ssd_rollback_locks(lock_fds)
    require_site_edge_enrollment_idle()
    installed, signed_bytes = read_installed_lock()
    require(verify_local_deployment(config, deps, load_public_key()) == (installed, signed_bytes),
            'site edge materialization signed generation changed')
    identity = installed.get('manifest_sha256')
    require(type(identity) is str and HASH.fullmatch(identity)
            and type(proof) is dict and proof.get('format') == 'homecloud-site-edge-enrollment-proof-v1'
            and proof.get('manifest_sha256') == identity, 'site edge materialization proof is stale')
    ingress = proof.get('legacy_ingress')
    require(type(ingress) is dict, 'site edge materialization legacy proof missing')
    signed_hashes = site_edge_signed_ingress(installed, ingress.get('image_ref'), ingress.get('image_id'),
                                             manifest_descriptor=ingress.get('manifest_descriptor'))
    require(proof.get('assets') == signed_hashes, 'site edge materialization asset authority changed')
    assets = site_edge_embedded_capsule(signed_hashes)
    root = CONFIG_PATH.parent / 'site-edge'
    ensure_site_edge_private_directory(root)
    capsules = root / 'capsules'
    ensure_site_edge_private_directory(capsules)
    destination = capsules / identity
    if os.path.lexists(destination):
        verify_site_edge_capsule_layout(destination, signed_hashes)
        return destination
    stage = Path(tempfile.mkdtemp(prefix='.capsule-', dir=capsules))
    try:
        verify_deployment_directory(stage, evidence=True)
        require(stage.lstat().st_gid == ROOT_GID, 'unsafe site edge staging owner')
        for path, payload in assets.items():
            write_private_file(stage / Path(path).name, payload,
                               site_edge_asset_mode(path), gid=ROOT_GID)
        verify_site_edge_capsule_layout(stage, signed_hashes)
        require(read_installed_lock() == (installed, signed_bytes), 'site edge materialization generation changed')
        verify_ssd_rollback_locks(lock_fds)
        require_site_edge_enrollment_idle()
        require(not os.path.lexists(destination), 'site edge capsule publication conflict')
        os.rename(stage, destination)
        fsync_dir(capsules)
        verify_site_edge_capsule_layout(destination, signed_hashes)
        return destination
    finally:
        if os.path.lexists(stage):
            shutil.rmtree(stage)
            fsync_dir(capsules)


SITE_EDGE_PROFILE_FILES = ('outer-main.conf','outer.conf','inner.conf.template','maps.conf','upgrade.conf',
                           'startup.sh','control.sh','inner-overlay.yml')


def site_edge_signed_legacy_file(config, installed, path):
    require(path in ('deploy/ingress/default.conf.template','deploy/ingress/upgrade.conf'),
            'unsupported site edge template source')
    expected = installed.get('source_files', {}).get(path)
    payload = read_deployment_file(Path(config['compose_project_dir']) / path, 0o644)
    require(type(expected) is str and HASH.fullmatch(expected)
            and 0 < len(payload) <= 65536 and hashlib.sha256(payload).hexdigest() == expected,
            'site edge legacy template differs from signed qualification')
    return payload


def site_edge_socket_directory():
    """Both qualified ingress containers may mount exactly this directory."""
    path = CONFIG_PATH.parent / 'site-edge' / 'private-socket'
    verify_deployment_parents(path)
    if not os.path.lexists(path):
        path.mkdir(mode=0o700)
        os.chmod(path, 0o755)
        fsync_dir(path.parent)
    verify_deployment_directory(path)
    info = path.lstat()
    require(info.st_gid == ROOT_GID and stat.S_IMODE(info.st_mode) == 0o755,
            'unsafe site edge socket directory')
    return path, [info.st_dev, info.st_ino]


SITE_EDGE_MANUAL_OPEN_BYTES=b'homecloud-site-manual-open-v1\n'
SITE_EDGE_MANUAL_AVAILABLE_BYTES=b'homecloud-site-manual-available-v1\n'


def site_edge_manual_directory(*,create=False):
    """Use one sticky subdirectory of the existing backend update inbox.

    No new backend service mount or restart: the backend already has this
    inbox. nginx gets only this independent read-only subdirectory, not the
    inbox/request or any update credentials. Root owns AVAILABLE; backend
    can change its own OPEN, never host READY.
    """
    inbox=BASE_DIR/'inbox';verify_deployment_parents(inbox)
    info=inbox.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid==ROOT_UID and info.st_gid==GID
            and stat.S_IMODE(info.st_mode)==0o770 and inbox.resolve(strict=True)==inbox,
            'unsafe site edge manual inbox')
    path=inbox/'site-maintenance'
    if create and not os.path.lexists(path):
        stage=Path(tempfile.mkdtemp(prefix='.site-maintenance-',dir=inbox))
        try:
            fd=os.open(stage/'OPEN',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
            with os.fdopen(fd,'wb') as stream:
                os.fchown(stream.fileno(),BACKEND_UID,GID);os.fchmod(stream.fileno(),0o644)
                stream.write(SITE_EDGE_MANUAL_OPEN_BYTES);stream.flush();os.fsync(stream.fileno())
            os.chown(stage,ROOT_UID,GID);os.chmod(stage,0o1775);fsync_dir(stage)
            require(not os.path.lexists(path),'site edge manual directory publication conflict')
            os.rename(stage,path);fsync_dir(inbox)
        finally:
            if os.path.lexists(stage):shutil.rmtree(stage);fsync_dir(inbox)
    entry=path.lstat()
    require(stat.S_ISDIR(entry.st_mode) and entry.st_uid==ROOT_UID and entry.st_gid==GID
            and stat.S_IMODE(entry.st_mode)==0o1775 and path.resolve(strict=True)==path
            and os.path.samestat(info,inbox.lstat()),'unsafe site edge manual directory')
    if hasattr(os,'listxattr'):
        require(not any(name in ('system.posix_acl_access','system.posix_acl_default') for name in
                        os.listxattr(path,follow_symlinks=False)),'unsafe site edge manual directory ACL')
    return path,[entry.st_dev,entry.st_ino]


def site_edge_manual_open(path):
    marker=path/'OPEN'
    if not os.path.lexists(marker):return False
    fd=os.open(marker,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC)
    with os.fdopen(fd,'rb') as stream:
        info=os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid==BACKEND_UID and info.st_gid==GID
                and stat.S_IMODE(info.st_mode)==0o644 and info.st_nlink==1
                and info.st_size==len(SITE_EDGE_MANUAL_OPEN_BYTES)
                and stream.read(len(SITE_EDGE_MANUAL_OPEN_BYTES)+1)==SITE_EDGE_MANUAL_OPEN_BYTES
                and os.path.samestat(info,marker.lstat()),'unsafe site edge manual OPEN marker')
    return True


def publish_site_edge_manual_available(manual):
    path=manual/'AVAILABLE'
    if not os.path.lexists(path):
        write_private_file(path,SITE_EDGE_MANUAL_AVAILABLE_BYTES,0o644,gid=ROOT_GID)
    require(read_upload_config_bytes(path,0o644,128)==SITE_EDGE_MANUAL_AVAILABLE_BYTES,
            'site edge manual availability authority differs')
    # Never recreate OPEN here. Absence is an administrator's durable manual
    # closure, independent of automatic maintenance and host reboot.
    return path


def site_edge_inner_overlay(profile, socket_directory):
    """One fixed local transformation: no public ingress ports, private socket.

    This is generated profile data, not a Compose argument until the verified
    controller and all signed recovery callers know this profile protocol.
    """
    template = json.dumps(str(profile / 'inner.conf.template'))
    private_socket = json.dumps(str(socket_directory))
    return ('services:\n  ingress:\n    ports: !reset []\n    volumes:\n'
            '      - type: bind\n        source: ' + template + '\n'
            '        target: /etc/nginx/templates/default.conf.template\n'
            '        read_only: true\n        bind: {create_host_path: false}\n'
            '      - type: bind\n        source: ' + private_socket + '\n'
            '        target: /run/homecloud-site-private\n'
            '        read_only: false\n        bind: {create_host_path: false}\n').encode()


def render_site_edge_profile_files(config, installed, proof, capsule, profile, socket_directory):
    assets = verify_site_edge_capsule_layout(capsule, proof['assets'])
    legacy = site_edge_signed_legacy_file(config, installed, 'deploy/ingress/default.conf.template')
    upgrade = site_edge_signed_legacy_file(config, installed, 'deploy/ingress/upgrade.conf')
    host = config.get('public_host')
    require(type(host) is str and 0 < len(host) <= 253 and all(
        re.fullmatch(r'[a-z0-9](?:[a-z0-9-]*[a-z0-9])?',label) and len(label) <= 63
        for label in host.split('.')), 'invalid site edge public host')
    # Execute only the exact byte string already bound to the verified signed
    # source manifest and embedded in this known worker. No arbitrary path/code.
    from types import ModuleType
    name = 'homecloud_site_edge_capsule_' + proof['manifest_sha256']
    require(name not in sys.modules, 'site edge capsule module already loaded')
    module = ModuleType(name)
    sys.modules[name] = module
    try:
        exec(compile(assets['deploy/site-edge/maintenance_contract.py'],
                     'signed-site-edge-capsule', 'exec'), module.__dict__)
        maps, outer, inner = module.render_private_transport(legacy.decode('utf-8'),assets['deploy/site-edge/maintenance-admin.html'])
        startup, control = module.render_edge_boot_scripts()
        main_config = module.render_edge_main_config()
    finally:
        del sys.modules[name]
    result = {'outer-main.conf':main_config.encode(), 'outer.conf':outer.replace('${PUBLIC_HOST}',host).encode(),
              'inner.conf.template':inner.encode(), 'maps.conf':maps.encode(),
              'upgrade.conf':upgrade, 'startup.sh':startup.encode(),
              'control.sh':control.encode(),
              'inner-overlay.yml':site_edge_inner_overlay(profile,socket_directory)}
    require(set(result) == set(SITE_EDGE_PROFILE_FILES) and all(
        type(payload) is bytes and 0 < len(payload) <= 65536 for payload in result.values()),
        'invalid signed site edge rendered profile')
    return result


def verify_site_edge_profile_layout(directory, receipt):
    verify_deployment_directory(directory,evidence=True)
    require(directory.lstat().st_gid == ROOT_GID and set(receipt['files']) == set(SITE_EDGE_PROFILE_FILES)
            and {path.name for path in directory.iterdir()} == set(SITE_EDGE_PROFILE_FILES) | {'profile.json'},
            'unsafe site edge profile layout')
    for name in (*SITE_EDGE_PROFILE_FILES,'profile.json'):
        path=directory/name
        require(path.lstat().st_gid == ROOT_GID, 'unsafe site edge profile file owner')
        raw=read_deployment_file(path,0o600)
        if name == 'profile.json':
            require(raw == (canonical(receipt)+'\n').encode(), 'site edge profile receipt differs')
        else:
            require(hashlib.sha256(raw).hexdigest() == receipt['files'][name], 'site edge rendered profile differs')
    return receipt


def site_edge_profile_path(proof):
    identity=proof['manifest_sha256'];legacy=proof['legacy_ingress']['container_id']
    require(all(type(value) is str and HASH.fullmatch(value) for value in (identity,legacy)),
            'invalid site edge immutable profile identity')
    # A rollback that recreates the legacy ingress gives it a new ID. Keep the
    # old attempt profile; a later retry can prepare new exact evidence without
    # overwriting it, while the signed content capsule stays manifest-scoped.
    return CONFIG_PATH.parent/'site-edge'/'profiles'/(identity+'-'+legacy)


def materialize_site_edge_profile(config, deps, lock_fds, proof):
    """Atomically prepare the exact private/outer config; never switch ports."""
    capsule=materialize_site_edge_capsule(config,deps,lock_fds,proof)
    installed,signed_bytes=read_installed_lock()
    require(installed.get('manifest_sha256') == proof['manifest_sha256']
            and verify_local_deployment(config,deps,load_public_key()) == (installed,signed_bytes),
            'site edge profile generation changed')
    root=CONFIG_PATH.parent/'site-edge'
    profiles=root/'profiles'
    ensure_site_edge_private_directory(profiles)
    destination=site_edge_profile_path(proof)
    # Validate signed input before creating the socket directory.
    site_edge_signed_legacy_file(config,installed,'deploy/ingress/default.conf.template')
    socket_directory,socket_identity=site_edge_socket_directory()
    require(not list(socket_directory.iterdir()), 'site edge private socket directory occupied before enrollment')
    manual,manual_identity=site_edge_manual_directory(create=True)
    require(not os.path.lexists(manual/'AVAILABLE'),'site edge manual state already active before enrollment')
    require(site_edge_manual_open(manual),'site edge initial manual gate not open')
    files=render_site_edge_profile_files(config,installed,proof,capsule,destination,socket_directory)
    receipt={'format':'homecloud-site-edge-profile-v1','manifest_sha256':proof['manifest_sha256'],
             'enrollment':proof,'socket_identity':socket_identity,'manual_identity':manual_identity,
             'files':{name:hashlib.sha256(payload).hexdigest() for name,payload in files.items()}}
    if os.path.lexists(destination):
        verify_site_edge_profile_layout(destination,receipt)
        return destination,receipt
    stage=Path(tempfile.mkdtemp(prefix='.profile-',dir=profiles))
    try:
        verify_deployment_directory(stage,evidence=True)
        require(stage.lstat().st_gid == ROOT_GID, 'unsafe site edge profile staging owner')
        for name,payload in files.items():
            write_private_file(stage/name,payload,0o600,gid=ROOT_GID)
        write_private_file(stage/'profile.json',(canonical(receipt)+'\n').encode(),0o600,gid=ROOT_GID)
        verify_site_edge_profile_layout(stage,receipt)
        verify_ssd_rollback_locks(lock_fds)
        require_site_edge_enrollment_idle()
        require(read_installed_lock() == (installed,signed_bytes), 'site edge profile generation changed during preparation')
        require(not os.path.lexists(destination), 'site edge profile publication conflict')
        os.rename(stage,destination)
        fsync_dir(profiles)
        verify_site_edge_profile_layout(destination,receipt)
        return destination,receipt
    finally:
        if os.path.lexists(stage):
            shutil.rmtree(stage)
            fsync_dir(profiles)

def site_edge_legacy_bindings(config, runtime, ports):
    """Only the canonical existing signed IPv4 TCP endpoint pair is eligible."""
    bind = runtime.get('PUBLIC_BIND_IP')
    try:
        require(type(bind) is str and str(ipaddress.IPv4Address(bind)) == bind,
                'noncanonical site edge legacy bind')
    except (ValueError, TypeError) as error:
        raise Refusal('noncanonical site edge legacy bind') from error
    http = runtime.get('PUBLIC_HTTP_PORT')
    https = runtime.get('PUBLIC_HTTPS_PORT')
    require(all(type(port) is str and re.fullmatch(r'[1-9][0-9]{0,4}', port)
                and 1 <= int(port) <= 65535 for port in (http, https))
            and http != https and https == str(config.get('https_port'))
            and runtime.get('PUBLIC_HOST') == config.get('public_host'),
            'site edge legacy endpoint differs from installed runtime')
    wanted = {80: http, 443: https}
    require(type(ports) is list and len(ports) == 2, 'unexpected site edge legacy ports')
    bindings = {}
    for item in ports:
        require(type(item) is dict and set(item) - {'mode'} == {
            'target', 'published', 'protocol', 'host_ip'}, 'unsupported site edge legacy port profile')
        target = item['target']
        published = item['published']
        require(type(target) is int and target in wanted and
                type(published) in (str, int) and str(published) == wanted[target]
                and item['protocol'] == 'tcp' and item['host_ip'] == bind
                and item.get('mode', 'ingress') == 'ingress', 'unqualified site edge legacy endpoint')
        key = str(target) + '/tcp'
        require(key not in bindings, 'duplicate site edge legacy port')
        bindings[key] = [{'HostIp': bind, 'HostPort': wanted[target]}]
    require(set(bindings) == {'80/tcp', '443/tcp'}, 'missing site edge legacy endpoint')
    return bindings


def verify_site_edge_legacy_bindings(expected, configured, live):
    """Refuse extra/public/wildcard bindings and actual runtime divergence."""
    require(type(expected) is dict and type(configured) is dict and type(live) is dict
            and configured == expected and live == expected,
            'site edge legacy container port ownership differs')


SITE_EDGE_PENDING_NAME = 'site-edge.pending.json'


def site_edge_pending_path():
    return CONFIG_PATH.parent / 'maintenance' / SITE_EDGE_PENDING_NAME


def require_site_edge_enrollment_idle():
    assert_no_foreign_operation()
    require(not journal_exists() and not any(os.path.lexists(path) for path in (
        checkpoint_intent(), BASE_DIR / 'status' / 'current.json',
        BASE_DIR / 'status' / 'archiving.json', BASE_DIR / 'inbox' / 'request.json',
        site_edge_pending_path(), site_edge_active_path(),
    )), 'site edge enrollment requires archived idle generation')


def site_edge_generation_supported(lock):
    sources=lock.get('source_files')
    return type(sources) is dict and all(type(sources.get(name)) is str and HASH.fullmatch(sources[name])
                                        for name in SITE_EDGE_ENROLLMENT_ASSETS)


def site_edge_bootstrap_receipt_path():
    return CONFIG_PATH.parent/'site-edge'/'bootstrap.json'


def site_edge_bootstrap_bytes(lock,payload):
    return (canonical({'format':'homecloud-site-edge-bootstrap-v1','manifest_sha256':lock['manifest_sha256'],
                       'lock_sha256':hashlib.sha256(payload).hexdigest()})+'\n').encode()


def prepare_site_edge_bootstrap_receipt(lock,payload):
    # Called ONLY by the existing signed fresh-install bootstrap after its
    # ordinary runtime image/migration/public health proof, before installed
    # lock publication. The timer still requires exact matching installed bytes.
    if not site_edge_generation_supported(lock): return
    path=site_edge_bootstrap_receipt_path();ensure_site_edge_private_directory(path.parent)
    expected=site_edge_bootstrap_bytes(lock,payload)
    if os.path.lexists(path):
        require(read_upload_config_bytes(path,0o600,16384)==expected,'site edge fresh bootstrap receipt conflicts')
    else: write_private_file(path,expected,0o600,gid=ROOT_GID)


def verify_site_edge_initial_success(lock,payload):
    # A signed update has the unique archived terminal ordinary receipt. Only
    # a real fresh bootstrap has the independent sealed fresh-install proof.
    try: verify_ssd_archived_success(lock['manifest_sha256'])
    except (Refusal,FileNotFoundError):
        path=site_edge_bootstrap_receipt_path()
        require(os.path.lexists(path) and read_upload_config_bytes(path,0o600,16384)==site_edge_bootstrap_bytes(lock,payload),
                'site edge requires archived success or exact signed fresh bootstrap')


def qualify_site_edge_enrollment_after_update(config, deps, lock_fds):
    """Read-only evidence for a later transactional edge enrollment.

    Old public topology and smoke_https remain unchanged. No writes, port stop,
    Docker create, archive invocation, manual mode or READY mutation occurs.
    The eventual controller must hold these locks and requalify immediately
    before handoff; clean installation requires its own separate authority.
    """
    verify_ssd_rollback_locks(lock_fds)
    require_site_edge_enrollment_idle()
    key = load_public_key()
    installed, signed_bytes = read_installed_lock()
    require(verify_local_deployment(config, deps, key) == (installed, signed_bytes),
            'site edge enrollment generation differs from signed installation')
    identity = installed.get('manifest_sha256')
    require(type(identity) is str and HASH.fullmatch(identity), 'invalid site edge generation')
    # Existing archived INSTALLED/COMPLETE receipt verification is identical for
    # SSD ON/OFF. Do not equate rollback STOP or lack of a receipt with success.
    verify_site_edge_initial_success(installed,signed_bytes)
    project, runtime_hash = verify_recovery_runtime(config, key, signed_updates=True)
    runtime = read_runtime_values(config)
    proof = qualify_upload_runtime(config, deps, installed, project)
    require(proof.get('manifest_sha256') == identity and proof.get('runtime_sha256') == runtime_hash
            and proof.get('project') == project, 'site edge runtime proof differs')
    rendered = render_release(config, deps, upload_receipt=proof['upload'])
    ingress = rendered['services']['ingress']
    container = proof['containers']['ingress']
    reference = ingress.get('image')
    expected = site_edge_legacy_bindings(config, runtime, ingress.get('ports'))
    base = compose_command(config, upload_receipt=proof['upload'])
    docker = base[:base.index('compose')]
    container_id = container.get('container_id')
    require(type(container_id) is str and HASH.fullmatch(container_id), 'invalid site edge legacy ingress identity')
    manifest_descriptor=observe_site_edge_ingress_identity(config,deps,installed,reference,container_id,container['image_id'])
    assets=site_edge_signed_ingress(installed,reference,container['image_id'],manifest_descriptor=manifest_descriptor)

    def prove_legacy_bindings():
        actual = []
        for selector in ('{{json .HostConfig.PortBindings}}', '{{json .NetworkSettings.Ports}}'):
            raw = check_output(config, deps, docker + ['container', 'inspect', '--format', selector, container_id])
            actual.append(json.loads(raw, object_pairs_hook=unique_upload_json))
        verify_site_edge_legacy_bindings(expected, *actual)

    prove_legacy_bindings()
    verify_database_migrations(config, deps, installed)
    # Intentionally test the *still working* original public ingress. No 503
    # acceptance or private smoke shortcut at this pre-enrollment boundary.
    smoke_https(config, deps)
    require(qualify_upload_runtime(config, deps, installed, project) == proof,
            'site edge legacy runtime changed during qualification')
    prove_legacy_bindings()
    require(observe_site_edge_ingress_identity(config,deps,installed,reference,container_id,container['image_id'])==manifest_descriptor,
            'site edge ingress manifest identity changed during qualification')
    require(read_installed_lock() == (installed, signed_bytes), 'site edge installed generation changed')
    verify_ssd_rollback_locks(lock_fds)
    require_site_edge_enrollment_idle()
    return {'format': 'homecloud-site-edge-enrollment-proof-v1',
            'manifest_sha256': identity, 'runtime_sha256': runtime_hash,
            'project': project, 'assets': assets,
            'legacy_ingress': {'container_id': container_id, 'image_ref': reference,
                               'image_id': container['image_id'], 'config_hash': container['config_hash'],
                               'bindings': expected,
                               **({'manifest_descriptor':manifest_descriptor} if manifest_descriptor is not None else {})}}


SITE_EDGE_FORWARD_TRANSITIONS = {
    # Create and verify the stopped outer while legacy still owns its ports.
    'ADMISSION_CLOSED':'EDGE_CREATE_INTENT',
    'EDGE_CREATE_INTENT':'EDGE_CREATED',
    'EDGE_CREATED':'LEGACY_STOP_INTENT',
    'LEGACY_STOP_INTENT':'LEGACY_STOPPED',
    'LEGACY_STOPPED':'EDGE_START_INTENT',
    'EDGE_START_INTENT':'EDGE_CLOSED',
    'EDGE_CLOSED':'PRIVATE_START_INTENT',
    'PRIVATE_START_INTENT':'PRIVATE_READY',
}
SITE_EDGE_ROLLBACK_TRANSITIONS = {
    'ROLLBACK_INTENT':'EDGE_RELEASED',
    'EDGE_RELEASED':'LEGACY_RESTORE_INTENT',
    'LEGACY_RESTORE_INTENT':'LEGACY_RESTORED',
}
SITE_EDGE_FORWARD_PHASES = frozenset(SITE_EDGE_FORWARD_TRANSITIONS) | {'PRIVATE_READY'}
SITE_EDGE_ROLLBACK_PHASES = frozenset(SITE_EDGE_ROLLBACK_TRANSITIONS) | {'LEGACY_RESTORED'}
SITE_EDGE_EVIDENCE_IDS = ('edge_container','private_ingress','restored_ingress')
SITE_EDGE_OPERATION_LABEL = 'io.homecloud.site-edge.operation'


def site_edge_outer_name(project):
    require(type(project) is str and re.fullmatch(r'[a-z][a-z0-9-]{1,30}',project),'invalid site edge project')
    return 'homecloud-site-edge-' + project


def validate_site_edge_intent(receipt):
    require(type(receipt) is dict and set(receipt) == {'format','operation','phase','enrollment','profile_sha256',*SITE_EDGE_EVIDENCE_IDS}
            and receipt['format'] == 'homecloud-site-edge-intent-v1'
            and type(receipt['operation']) is str
            and re.fullmatch(r'[0-9a-f]{32}', receipt['operation'])
            and type(receipt['phase']) is str and receipt['phase'] in SITE_EDGE_FORWARD_PHASES | SITE_EDGE_ROLLBACK_PHASES
            and type(receipt['profile_sha256']) is str and HASH.fullmatch(receipt['profile_sha256']),
            'invalid site edge enrollment intent')
    proof = receipt['enrollment']
    require(type(proof) is dict and set(proof) == {
        'format','manifest_sha256','runtime_sha256','project','assets','legacy_ingress'}
        and proof['format'] == 'homecloud-site-edge-enrollment-proof-v1'
        and all(type(proof[k]) is str and HASH.fullmatch(proof[k])
                for k in ('manifest_sha256','runtime_sha256'))
        and type(proof['project']) is str and re.fullmatch(r'[a-z][a-z0-9-]{1,30}', proof['project']),
        'invalid site edge enrollment proof')
    require(type(proof['assets']) is dict and set(proof['assets']) == set(SITE_EDGE_ENROLLMENT_ASSETS)
            and all(type(value) is str and HASH.fullmatch(value) for value in proof['assets'].values()),
            'invalid site edge enrollment asset binding')
    legacy = proof['legacy_ingress']
    require(type(legacy) is dict and set(legacy)-{'manifest_descriptor'} == {
        'container_id','image_ref','image_id','config_hash','bindings'}
        and all(type(legacy[k]) is str and HASH.fullmatch(legacy[k])
                for k in ('container_id','config_hash'))
        and type(legacy['image_id']) is str and DIGEST.fullmatch(legacy['image_id'])
        and type(legacy['image_ref']) is str
        and legacy['image_ref'].startswith(SITE_EDGE_INGRESS_REPOSITORY + '@')
        and DIGEST.fullmatch(legacy['image_ref'].rsplit('@',1)[1]),
        'invalid site edge enrollment ingress binding')
    if 'manifest_descriptor' in legacy:
        require(site_edge_manifest_descriptor(legacy['manifest_descriptor'],legacy['image_ref'].rsplit('@',1)[1])
                    ==legacy['manifest_descriptor'],'invalid site edge enrollment manifest descriptor')
    bindings = legacy['bindings']
    require(type(bindings) is dict and set(bindings) == {'80/tcp','443/tcp'}, 'invalid site edge port binding')
    hosts, ports = set(), set()
    for items in bindings.values():
        require(type(items) is list and len(items) == 1 and type(items[0]) is dict
                and set(items[0]) == {'HostIp','HostPort'}, 'invalid site edge port binding')
        host, port = items[0]['HostIp'], items[0]['HostPort']
        try:
            require(type(host) is str and str(ipaddress.IPv4Address(host)) == host,
                    'invalid site edge port bind address')
        except (ValueError,TypeError) as error:
            raise Refusal('invalid site edge port bind address') from error
        require(type(port) is str and re.fullmatch(r'[1-9][0-9]{0,4}',port)
                and 1 <= int(port) <= 65535,'invalid site edge bound port')
        hosts.add(host); ports.add(port)
    require(len(hosts) == 1 and len(ports) == 2, 'invalid site edge endpoint pair')
    edge,private,restored=(receipt[key] for key in SITE_EDGE_EVIDENCE_IDS)
    observed=[item for item in (edge,private,restored) if item is not None]
    require(all(type(item) is str and HASH.fullmatch(item) for item in observed)
            and len(set(observed)) == len(observed)
            and legacy['container_id'] not in (edge,private)
            and (private is None or edge is not None), 'invalid site edge observed container IDs')
    phase=receipt['phase']
    if phase in ('ADMISSION_CLOSED','EDGE_CREATE_INTENT'):
        require(not observed,'premature site edge ownership evidence')
    elif phase in ('EDGE_CREATED','LEGACY_STOP_INTENT','LEGACY_STOPPED','EDGE_START_INTENT','EDGE_CLOSED','PRIVATE_START_INTENT'):
        require(edge is not None and private is None and restored is None,'invalid created edge evidence')
    elif phase == 'PRIVATE_READY':
        require(edge is not None and private is not None and restored is None,'invalid private ingress evidence')
    elif phase == 'LEGACY_RESTORED':
        require(restored is not None,'legacy rollback ownership not established')
    else:
        require(restored is None,'premature restored legacy evidence')
    return receipt


def read_site_edge_enrollment_intent():
    path = site_edge_pending_path()
    verify_deployment_parents(path)
    raw = read_upload_config_bytes(path, 0o600, 16384)
    try:
        receipt = json.loads(raw, object_pairs_hook=unique_upload_json)
    except (ValueError,TypeError) as error:
        raise Refusal('invalid site edge enrollment intent') from error
    require(raw == (canonical(receipt) + '\n').encode(), 'noncanonical site edge enrollment intent')
    return validate_site_edge_intent(receipt)


def begin_site_edge_enrollment_intent(config, deps, lock_fds, proof):
    """Publish the durable upload-admission fence BEFORE any port operation.

    No Docker create/stop/action is performed here. The exact existing shared
    PostgreSQL admission lease spans the idle proof, publication and recheck.
    Only the future enrollment/rollback controller may consume this intent.
    If authority is lost after publication the fence stays closed, including
    after process death. It is not the ordinary backend startup inhibitor.
    """
    require(qualify_site_edge_enrollment_after_update(config, deps, lock_fds) == proof,
            'site edge legacy proof changed before enrollment')
    _, profile_receipt = materialize_site_edge_profile(config, deps, lock_fds, proof)
    profile_digest = hashlib.sha256((canonical(profile_receipt)+'\n').encode()).hexdigest()
    installed, signed_bytes = read_installed_lock()
    require(installed.get('manifest_sha256') == proof['manifest_sha256'],
            'site edge enrollment installed generation changed')
    upload = read_upload_lifecycle_contract(config, installed)
    factory, confirm_runtime = bind_ssd_drain_session(config, deps, installed,
        proof['project'], upload, site_edge=True)
    with ssd_update_drain(factory, confirm_runtime) as confirm_handoff:
        confirm_handoff()
        verify_ssd_rollback_locks(lock_fds)
        require_site_edge_enrollment_idle()
        require(read_installed_lock() == (installed, signed_bytes), 'site edge enrollment generation changed')
        path = site_edge_pending_path()
        receipt = validate_site_edge_intent({'format':'homecloud-site-edge-intent-v1',
            'operation':os.urandom(16).hex(), 'phase':'ADMISSION_CLOSED', 'enrollment':proof,
            'profile_sha256':profile_digest,'edge_container':None,
            'private_ingress':None,'restored_ingress':None})
        # Same root operation locks as every supported backup/restore/update.
        # Atomic replace of a previously absent known marker, fsynced by this
        # existing writer. If anything after publication fails, never unlink it.
        require(not os.path.lexists(path), 'site edge enrollment intent already exists')
        write_private_file(path, (canonical(receipt) + '\n').encode(), 0o600, gid=ROOT_GID)
        require(read_site_edge_enrollment_intent() == receipt, 'site edge enrollment intent changed')
        confirm_handoff()
        return receipt


def require_site_edge_recovery_exclusive(lock_fds, receipt):
    verify_ssd_rollback_locks(lock_fds)
    require(read_site_edge_enrollment_intent() == receipt,'site edge recovery receipt changed')
    assert_no_foreign_operation(site_edge_receipt=receipt)
    # A user can queue a new update while recovery is interrupted. Preserve
    # that request; the pending site-edge fence prevents its installer from
    # starting. Any actual updater transaction/current receipt is ambiguous.
    require(not journal_exists() and not any(os.path.lexists(path) for path in (
        checkpoint_intent(), BASE_DIR/'status'/'current.json', BASE_DIR/'status'/'archiving.json',
    )), 'another updater lifecycle prevents site edge recovery')


def advance_site_edge_enrollment_intent(lock_fds, expected, phase, **identities):
    """Atomic journal advance under both root operation locks.

    Callers must *observe* each side effect/identity before recording the
    following phase. Before every side effect the preceding INTENT is durable.
    No command, port action or ACTIVE promotion is performed by this writer.
    """
    validate_site_edge_intent(expected)
    require_site_edge_recovery_exclusive(lock_fds,expected)
    prior=expected['phase']
    forward=SITE_EDGE_FORWARD_TRANSITIONS.get(prior)
    recovery=SITE_EDGE_ROLLBACK_TRANSITIONS.get(prior)
    require(phase in (forward,recovery) and phase is not None
            or (phase == 'ROLLBACK_INTENT' and prior in SITE_EDGE_FORWARD_PHASES),
            'invalid site edge journal transition')
    allowed={
        'EDGE_CREATED':{'edge_container'},
        'PRIVATE_READY':{'private_ingress'},
        'LEGACY_RESTORED':{'restored_ingress'},
    }.get(phase,set())
    if phase == 'ROLLBACK_INTENT':
        # A timed-out create/recreate may have completed before its observation
        # was recorded. The recovery controller may bind that exact observed
        # owned instance, not replace existing identity or claim arbitrary IDs.
        allowed=({'edge_container'} if prior == 'EDGE_CREATE_INTENT' else
                 {'private_ingress'} if prior == 'PRIVATE_START_INTENT' else set())
    require(set(identities) <= allowed and all(expected[key] is None for key in identities),
            'site edge journal identity change not allowed')
    candidate=validate_site_edge_intent({**expected,**identities,'phase':phase})
    path=site_edge_pending_path()
    write_private_file(path,(canonical(candidate)+'\n').encode(),0o600,gid=ROOT_GID)
    require(read_site_edge_enrollment_intent() == candidate,'site edge journal publication changed')
    return candidate


def verify_site_edge_rollback_restored(config,deps,lock_fds,receipt):
    """Prove the old signed app topology is healthy after actual rollback."""
    require_site_edge_recovery_exclusive(lock_fds,receipt)
    require(receipt['phase'] == 'LEGACY_RESTORED','site edge rollback not restored')
    proof=receipt['enrollment']; legacy=proof['legacy_ingress']
    installed,signed_bytes=read_installed_lock()
    key=load_public_key()
    require(installed.get('manifest_sha256') == proof['manifest_sha256']
            and verify_local_deployment(config,deps,key) == (installed,signed_bytes),
            'site edge rollback signed generation changed')
    project,runtime_hash=verify_recovery_runtime(config,key,signed_updates=True)
    require(project == proof['project'] and runtime_hash == proof['runtime_sha256'],
            'site edge rollback installed runtime changed')
    runtime=read_runtime_values(config)
    observed=qualify_upload_runtime(config,deps,installed,project)
    ingress_proof=observed['containers']['ingress']
    require(observed.get('manifest_sha256') == proof['manifest_sha256']
            and observed.get('runtime_sha256') == runtime_hash and observed.get('project') == project
            and ingress_proof.get('container_id') == receipt['restored_ingress']
            and ingress_proof.get('image_id') == legacy['image_id']
            and ingress_proof.get('config_hash') == legacy['config_hash'],
            'site edge rollback legacy ingress differs')
    rendered=render_release(config,deps,upload_receipt=observed['upload'])
    ingress=rendered['services']['ingress']
    require(ingress.get('image') == legacy['image_ref']
            and site_edge_signed_ingress(installed,ingress['image'],ingress_proof['image_id'],
                                         manifest_descriptor=legacy.get('manifest_descriptor')) == proof['assets']
            and site_edge_legacy_bindings(config,runtime,ingress.get('ports')) == legacy['bindings'],
            'site edge rollback legacy Compose contract changed')
    command=compose_command(config,upload_receipt=observed['upload'])
    docker=command[:command.index('compose')]

    def prove_legacy_owners():
        descriptor=observe_site_edge_ingress_identity(config,deps,installed,legacy['image_ref'],
                                                     receipt['restored_ingress'],legacy['image_id'])
        require(legacy.get('manifest_descriptor') is None or descriptor==legacy['manifest_descriptor'],
                'site edge rollback manifest identity changed')
        bindings=[]
        for selector in ('{{json .HostConfig.PortBindings}}','{{json .NetworkSettings.Ports}}'):
            raw=check_output(config,deps,docker+['container','inspect','--format',selector,receipt['restored_ingress']])
            bindings.append(json.loads(raw,object_pairs_hook=unique_upload_json))
        verify_site_edge_legacy_bindings(legacy['bindings'],*bindings)
        # No remaining outer edge can seize the original port on Docker reboot.
        # Both the exact operation label and deterministic reserved name must
        # be absent, including stopped containers. No arbitrary container stop.
        for selector in ('label='+SITE_EDGE_OPERATION_LABEL+'='+receipt['operation'],
                         'name=^/'+site_edge_outer_name(project)+'$'):
            require(not check_output(config,deps,docker+['ps','--all','--no-trunc','--filter',selector,'--format','{{.ID}}']),
                    'site edge rollback still has outer container')
    prove_legacy_owners()
    verify_database_migrations(config,deps,installed)
    smoke_https(config,deps)
    require(qualify_upload_runtime(config,deps,installed,project) == observed,
            'site edge rollback application runtime changed')
    prove_legacy_owners()
    require(read_installed_lock() == (installed,signed_bytes),'site edge rollback installed generation changed')
    require_site_edge_recovery_exclusive(lock_fds,receipt)
    return {'container_id':receipt['restored_ingress'],'image_id':legacy['image_id'],
            'config_hash':legacy['config_hash'],'bindings':legacy['bindings']}


def retire_site_edge_rollback(config,deps,lock_fds,receipt):
    """Clear only exact recovered marker, after durable terminal proof."""
    observed=verify_site_edge_rollback_restored(config,deps,lock_fds,receipt)
    attempts=CONFIG_PATH.parent/'site-edge'/'attempts'
    ensure_site_edge_private_directory(attempts)
    terminal=attempts/(receipt['operation']+'.json')
    outcome={'format':'homecloud-site-edge-terminal-v1','outcome':'ROLLED_BACK',
             'intent':receipt,'restored_legacy':observed}
    raw=(canonical(outcome)+'\n').encode()
    if os.path.lexists(terminal):
        require(read_upload_config_bytes(terminal,0o600,16384) == raw,'site edge terminal rollback proof conflict')
    else:
        write_private_file(terminal,raw,0o600,gid=ROOT_GID)
    require(read_upload_config_bytes(terminal,0o600,16384) == raw,'site edge terminal rollback proof differs')
    require_site_edge_recovery_exclusive(lock_fds,receipt)
    path=site_edge_pending_path()
    path.unlink()
    fsync_dir(path.parent)
    return outcome




def load_site_edge_handoff_profile(config,deps,lock_fds,receipt):
    """Re-derive exact immutable profile under the owned pending transaction."""
    require_site_edge_recovery_exclusive(lock_fds,receipt)
    proof=receipt['enrollment'];identity=proof['manifest_sha256']
    installed,signed_bytes=read_installed_lock()
    key=load_public_key()
    require(installed.get('manifest_sha256') == identity
            and verify_local_deployment(config,deps,key) == (installed,signed_bytes),
            'site edge handoff signed generation changed')
    project,runtime_hash=verify_recovery_runtime(config,key,signed_updates=True)
    require(project == proof['project'] and runtime_hash == proof['runtime_sha256'],
            'site edge handoff runtime authority changed')
    require(site_edge_signed_ingress(installed,proof['legacy_ingress']['image_ref'],
                                    proof['legacy_ingress']['image_id'],
                                    manifest_descriptor=proof['legacy_ingress'].get('manifest_descriptor')) == proof['assets'],
            'site edge handoff signed artifact changed')
    return site_edge_profile_context(config,installed,signed_bytes,receipt)


def site_edge_profile_context(config,installed,signed_bytes,receipt):
    """Re-derive exact profile bytes from previously verified signed authority."""
    proof=receipt['enrollment'];identity=proof['manifest_sha256']
    root=CONFIG_PATH.parent/'site-edge'
    capsule=root/'capsules'/identity;profile=site_edge_profile_path(proof)
    verify_deployment_parents(profile)
    verify_deployment_directory(profile,evidence=True)
    raw=read_upload_config_bytes(profile/'profile.json',0o600,16384)
    require(hashlib.sha256(raw).hexdigest() == receipt['profile_sha256'], 'site edge handoff profile receipt changed')
    profile_receipt=json.loads(raw,object_pairs_hook=unique_upload_json)
    require(type(profile_receipt) is dict and set(profile_receipt) == {
        'format','manifest_sha256','enrollment','socket_identity','manual_identity','files'}
        and profile_receipt['format'] == 'homecloud-site-edge-profile-v1'
        and profile_receipt['manifest_sha256'] == identity and profile_receipt['enrollment'] == proof,
        'site edge profile identity differs from enrollment')
    private=root/'private-socket'
    verify_deployment_parents(private);verify_deployment_directory(private)
    info=private.lstat()
    require(info.st_gid == ROOT_GID and stat.S_IMODE(info.st_mode) == 0o755
            and profile_receipt['socket_identity'] == [info.st_dev,info.st_ino],
            'site edge private socket identity changed')
    manual,manual_identity=site_edge_manual_directory()
    require(manual_identity==profile_receipt['manual_identity'],'site edge manual directory identity changed')
    files=render_site_edge_profile_files(config,installed,proof,capsule,profile,private)
    require(profile_receipt['files'] == {name:hashlib.sha256(payload).hexdigest() for name,payload in files.items()},
            'site edge profile not derivable from signed generation')
    verify_site_edge_profile_layout(profile,profile_receipt)
    return {'profile':profile,'capsule':capsule,'private':private,'manual':manual,'profile_receipt':profile_receipt,
            'installed':installed,'runtime':read_runtime_values(config),'signed_bytes':signed_bytes}


def site_edge_active_path():
    return CONFIG_PATH.parent/'site-edge'/'active.json'


def read_site_edge_active_receipt():
    path=site_edge_active_path();verify_deployment_parents(path)
    raw=read_upload_config_bytes(path,0o600,32768)
    receipt=json.loads(raw,object_pairs_hook=unique_upload_json)
    require(raw==(canonical(receipt)+'\n').encode() and type(receipt) is dict
            and set(receipt)=={'format','intent','lock_sha256','signature_sha256','endpoint'}
            and receipt['format']=='homecloud-site-edge-active-v1'
            and all(type(receipt[name]) is str and HASH.fullmatch(receipt[name])
                    for name in ('lock_sha256','signature_sha256')),
            'invalid site edge active receipt')
    require(validate_site_edge_intent(receipt['intent'])['phase']=='PRIVATE_READY',
            'site edge activation lacks closed ready evidence')
    require(type(receipt['endpoint']) is dict and set(receipt['endpoint'])=={
        'COMPOSE_PROJECT_NAME','PUBLIC_HOST','PUBLIC_BIND_IP','PUBLIC_HTTP_PORT','PUBLIC_HTTPS_PORT',
        'TLS_CERT_DIR','ACME_WEBROOT_DIR'} and all(type(value) is str and value
                                                for value in receipt['endpoint'].values()),
        'invalid site edge active endpoint')
    return receipt


def site_edge_active_endpoint(config,runtime,intent):
    fields=('COMPOSE_PROJECT_NAME','PUBLIC_HOST','PUBLIC_BIND_IP','PUBLIC_HTTP_PORT','PUBLIC_HTTPS_PORT',
            'TLS_CERT_DIR','ACME_WEBROOT_DIR')
    endpoint={field:runtime.get(field) for field in fields}
    require(all(type(value) is str and value for value in endpoint.values())
            and endpoint['COMPOSE_PROJECT_NAME']==intent['enrollment']['project'],
            'site edge runtime endpoint incomplete')
    bindings=intent['enrollment']['legacy_ingress']['bindings']
    ports=[{'target':int(key.split('/')[0]),'published':value[0]['HostPort'],
            'host_ip':value[0]['HostIp'],'protocol':'tcp'} for key,value in bindings.items()]
    require(site_edge_legacy_bindings(config,runtime,ports)==bindings,'site edge active endpoint changed')
    return endpoint


def site_edge_active_evidence(intent):
    return CONFIG_PATH.parent/'site-edge'/'authority'/intent['operation']


def verify_retained_site_edge_lock(config,deps,active):
    """Keep the original outer's signature authority independent of app updates."""
    evidence=site_edge_active_evidence(active['intent']);verify_deployment_parents(evidence)
    verify_deployment_directory(evidence,evidence=True)
    require(evidence.lstat().st_gid==ROOT_GID and {path.name for path in evidence.iterdir()}=={
        'release-lock.json','release-lock.json.sig'},'unexpected site edge retained authority layout')
    payload=read_upload_config_bytes(evidence/'release-lock.json',0o600,MAX_BODY)
    signature=read_upload_config_bytes(evidence/'release-lock.json.sig',0o600,MAX_BODY)
    require(hashlib.sha256(payload).hexdigest()==active['lock_sha256']
            and hashlib.sha256(signature).hexdigest()==active['signature_sha256'],
            'site edge retained signature authority changed')
    verify_signature(payload,signature.decode('ascii'),load_public_key(),deps)
    lock=json.loads(payload,object_pairs_hook=unique_upload_json)
    validate_lock(lock,channel=configured_channel(config))
    identity=dict(lock);claimed=identity.pop('manifest_sha256',None)
    proof=active['intent']['enrollment']
    require(claimed==proof['manifest_sha256']==hashlib.sha256(canonical(identity).encode()).hexdigest()
            and site_edge_signed_ingress(lock,proof['legacy_ingress']['image_ref'],
                                         proof['legacy_ingress']['image_id'],
                                         manifest_descriptor=proof['legacy_ingress'].get('manifest_descriptor'))==proof['assets'],
            'site edge retained signed artifact differs')
    return lock


def qualified_active_site_edge(config,*,deps=None,verified_lock=None):
    """Read-only qualification: an old install has no overlay; active is exact.

    Future signed app generations may change the inner image but must still
    authorize the same edge protocol and template. Outer image rotation is a
    separate transaction, not a side effect of changing the app image ref.
    """
    if not os.path.lexists(site_edge_active_path()): return None
    if deps is None: deps=Deps()
    active=read_site_edge_active_receipt();intent=active['intent']
    original=verify_retained_site_edge_lock(config,deps,active)
    if verified_lock is None:
        verified_lock,_=verify_local_deployment(config,deps,load_public_key())
    compatible=(*SITE_EDGE_ENROLLMENT_ASSETS,'deploy/ingress/default.conf.template','deploy/ingress/upgrade.conf')
    require(all(type(original.get('source_files',{}).get(name)) is str
                and HASH.fullmatch(original['source_files'][name])
                and verified_lock.get('source_files',{}).get(name)==original['source_files'][name]
                for name in compatible),'site edge protocol change requires qualified rotation')
    runtime=read_runtime_values(config)
    require(site_edge_active_endpoint(config,runtime,intent)==active['endpoint'],
            'site edge active endpoint changed')
    context=site_edge_profile_context(config,original,None,intent)
    if not os.path.lexists(site_edge_pending_path()):
        require(read_upload_config_bytes(context['manual']/'AVAILABLE',0o644,128)==SITE_EDGE_MANUAL_AVAILABLE_BYTES,
                'site edge manual availability marker not durable')
    require(context['runtime']==runtime and read_site_edge_active_receipt()==active,
            'site edge active authority changed during qualification')
    return {**context,'intent':intent,'active':active,'installed':verified_lock,'original':original,
            'path':str(context['profile']/'inner-overlay.yml')}


def publish_site_edge_active(config,deps,lock_fds,intent,operations):
    """Durable promotion while both locks and the admission fence are held.

    This publishes topology only: READY remains absent until separately
    verified gate reconciliation. A crash after publication retains its fence
    and may retry only the same active receipt, never delete proven ownership.
    """
    require_site_edge_recovery_exclusive(lock_fds,intent)
    require(intent['phase']=='PRIVATE_READY','site edge is not closed/private ready')
    context=load_site_edge_handoff_profile(config,deps,lock_fds,intent)
    require(operations.verify_private_ready(intent) is True,'site edge actual private readiness not verified')
    signature=read_deployment_file(Path(config['compose_project_dir'])/RELEASE_EVIDENCE_DIR/'release-lock.json.sig',0o600)
    payload=context['signed_bytes']
    outcome={'format':'homecloud-site-edge-active-v1','intent':intent,
             'lock_sha256':hashlib.sha256(payload).hexdigest(),
             'signature_sha256':hashlib.sha256(signature).hexdigest(),
             'endpoint':site_edge_active_endpoint(config,context['runtime'],intent)}
    evidence=site_edge_active_evidence(intent);ensure_site_edge_private_directory(evidence.parent)
    if not os.path.lexists(evidence):
        stage=Path(tempfile.mkdtemp(prefix='.authority-',dir=evidence.parent))
        try:
            for name,data in (('release-lock.json',payload),('release-lock.json.sig',signature)):
                write_private_file(stage/name,data,0o600,gid=ROOT_GID)
            fsync_dir(stage);require(not os.path.lexists(evidence),'site edge retained authority conflict')
            os.rename(stage,evidence);fsync_dir(evidence.parent)
        finally:
            if os.path.lexists(stage):shutil.rmtree(stage);fsync_dir(evidence.parent)
    require(verify_retained_site_edge_lock(config,deps,outcome)==context['installed'],
            'site edge retained deployment differs from verified installation')
    path=site_edge_active_path();raw=(canonical(outcome)+'\n').encode()
    if os.path.lexists(path):
        require(read_site_edge_active_receipt()==outcome,'conflicting active site edge publication')
    else:
        write_private_file(path,raw,0o600,gid=ROOT_GID)
    require(read_site_edge_active_receipt()==outcome,'site edge active receipt publication differs')
    # Re-fsync in the retry path: prior process could have died immediately
    # after replace, before its directory fsync completed.
    fsync_dir(path.parent)
    require_site_edge_recovery_exclusive(lock_fds,intent)
    require(operations.verify_private_ready(intent) is True,'site edge private readiness changed')
    publish_site_edge_manual_available(context['manual'])
    path=site_edge_pending_path();path.unlink();fsync_dir(path.parent)
    return outcome


SITE_EDGE_TMPFS = {
    '/run/homecloud-site-edge':'rw,nosuid,nodev,noexec,size=1048576,mode=0755',
    '/var/cache/nginx':'rw,nosuid,nodev,noexec,size=67108864,mode=0755',
}
SITE_EDGE_CAPABILITIES = ('CHOWN','DAC_OVERRIDE','SETUID','SETGID','NET_BIND_SERVICE')
SITE_EDGE_MEMORY = 128 * MIB
SITE_EDGE_PIDS = 128


def site_edge_outer_plan(receipt,context):
    """Fixed outer container contract; no Docker socket or app-network peer.

    Call only after load_site_edge_handoff_profile, which rebinds the signed
    generation and immutable profile. The outer private socket is read-only.
    """
    validate_site_edge_intent(receipt)
    proof=receipt['enrollment'];legacy=proof['legacy_ingress']
    profile=context['profile'];capsule=context['capsule'];runtime=context['runtime']
    mount_pairs=(
        (profile/'outer-main.conf','/etc/nginx/nginx.conf'),
        (profile/'outer.conf','/etc/nginx/conf.d/default.conf'),
        (profile/'maps.conf','/etc/nginx/conf.d/00-site-edge-maps.conf'),
        (profile/'upgrade.conf','/etc/nginx/conf.d/upgrade.conf'),
        (profile/'startup.sh','/edge-startup.sh'),
        (profile/'control.sh','/edge-control.sh'),
        (capsule/'maintenance.html','/usr/share/homecloud-site-edge/maintenance.html'),
        (capsule/'maintenance.json','/usr/share/homecloud-site-edge/maintenance.json'),
        (capsule/'maintenance-admin.html','/usr/share/homecloud-site-edge/maintenance-admin.html'),
        (context['manual'],'/run/homecloud-site-manual'),
        (context['private'],'/run/homecloud-site-private'),
        (runtime.get('TLS_CERT_DIR'),'/etc/nginx/tls'),
        (runtime.get('ACME_WEBROOT_DIR'),'/var/www/acme'),
    )
    mounts=[]
    for source,destination in mount_pairs:
        require(isinstance(source,(str,Path)) and os.path.isabs(str(source))
                and os.path.normpath(str(source)) == str(source)
                and not any(ch in str(source) for ch in (',','\n','\r','\x00')),
                'unsupported site edge bind path')
        mounts.append({'source':str(source),'destination':destination,'readonly':True})
    return {'name':site_edge_outer_name(proof['project']),'network':'bridge',
            'labels':{SITE_EDGE_OPERATION_LABEL:receipt['operation'],
                      'io.homecloud.site-edge.manifest':proof['manifest_sha256'],
                      'io.homecloud.site-edge.profile':receipt['profile_sha256']},
            'mounts':mounts,'bindings':legacy['bindings'],'reference':legacy['image_ref'],
            'image_id':legacy['image_id'],'manifest_descriptor':legacy.get('manifest_descriptor'),
            'tmpfs':dict(SITE_EDGE_TMPFS)}


def site_edge_outer_create_args(plan):
    """Exactly the reviewed container profile, not a user-provided command."""
    args=['create','--name',plan['name'],'--platform','linux/amd64','--network',plan['network'],
          '--restart','unless-stopped','--read-only','--user','0:0','--cap-drop','ALL',
          '--security-opt','no-new-privileges:true','--memory',str(SITE_EDGE_MEMORY),
          '--pids-limit',str(SITE_EDGE_PIDS),'--log-driver','json-file','--log-opt','max-size=10m',
          '--log-opt','max-file=3']
    for capability in SITE_EDGE_CAPABILITIES:
        args+=['--cap-add',capability]
    for key,value in plan['labels'].items():
        args+=['--label',key+'='+value]
    for port,items in plan['bindings'].items():
        require(len(items)==1,'invalid site edge publish profile')
        item=items[0]
        args+=['--publish',item['HostIp']+':'+item['HostPort']+':'+port]
    for mount in plan['mounts']:
        args+=['--mount','type=bind,src='+mount['source']+',dst='+mount['destination']+',readonly']
    for target,options in plan['tmpfs'].items():
        args+=['--tmpfs',target+':'+options]
    return args+['--entrypoint','/bin/sh',plan['reference'],'/edge-startup.sh']


def verify_site_edge_outer_inspection(plan, inspected, *, running):
    """Prove ownership, read-only mounts, exact digest/ports and boot profile."""
    require((running is None or type(running) is bool) and type(inspected) is dict,'invalid site edge container evidence')
    config=inspected.get('Config');host=inspected.get('HostConfig');state=inspected.get('State')
    require(all(type(item) is dict for item in (config,host,state)), 'incomplete site edge container evidence')
    labels=config.get('Labels')
    require(type(labels) is dict and all(labels.get(key)==value for key,value in plan['labels'].items())
            and not any(key.startswith('com.docker.compose.') for key in labels)
            and inspected.get('Name') == '/'+plan['name']
            and type(inspected.get('Id')) is str and HASH.fullmatch(inspected['Id'])
            and inspected.get('Image') == plan['image_id'] and config.get('Image') == plan['reference']
            and config.get('Entrypoint') == ['/bin/sh'] and config.get('Cmd') == ['/edge-startup.sh']
            and config.get('User') == '0:0', 'site edge container identity/profile differs')
    verify_site_edge_container_manifest_descriptor(inspected,plan.get('manifest_descriptor'))
    def caps(values):
        require(type(values) is list and all(type(value) is str for value in values),'invalid site edge capabilities')
        return {value.removeprefix('CAP_') for value in values}
    require(host.get('NetworkMode') == plan['network'] and host.get('ReadonlyRootfs') is True
            and host.get('Privileged') is False and host.get('Memory') == SITE_EDGE_MEMORY
            and host.get('PidsLimit') == SITE_EDGE_PIDS
            and caps(host.get('CapDrop')) == {'ALL'} and caps(host.get('CapAdd')) == set(SITE_EDGE_CAPABILITIES)
            and host.get('SecurityOpt') == ['no-new-privileges:true']
            and host.get('RestartPolicy',{}).get('Name') == 'unless-stopped'
            and (host.get('PortBindings') or {}) == plan['bindings'] and host.get('Tmpfs') == plan['tmpfs']
            and host.get('LogConfig') == {'Type':'json-file','Config':{'max-size':'10m','max-file':'3'}},
            'site edge Docker security/runtime profile differs')
    expected={mount['destination']:{'source':mount['source'],'readonly':True} for mount in plan['mounts']}
    actual={}
    mounts=inspected.get('Mounts')
    require(type(mounts) is list,'site edge bind mount inspection missing')
    for mount in mounts:
        require(type(mount) is dict and type(mount.get('Destination')) is str,'invalid site edge mount')
        if mount.get('Type') == 'tmpfs' and mount['Destination'] in plan['tmpfs']:
            continue
        require(mount.get('Type') == 'bind' and mount['Destination'] not in actual,
                'unexpected site edge mount')
        actual[mount['Destination']]={'source':mount.get('Source'),'readonly':mount.get('RW') is False}
    require(actual == expected,'site edge bind mount contract differs')
    if running is None:
        # Ownership alone is enough to stop this exact failed/restarting edge
        # during rollback, never enough to grant readiness or bind proof.
        return inspected['Id']
    require(state.get('Paused') is False and state.get('Restarting') is False and state.get('Dead') is False,
            'unqualified site edge container state')
    if running:
        require(state.get('Running') is True and state.get('Status') == 'running', 'site edge is not running')
        network=inspected.get('NetworkSettings',{})
        require(network.get('Ports') == plan['bindings'] and set(network.get('Networks',{})) == {plan['network']},
                'site edge actual public port or network ownership differs')
    else:
        require(state.get('Running') is False and state.get('Status') in ('created','exited'),
                'site edge is not stopped')
    return inspected['Id']



def site_edge_verify_private_compose(before, after, profile, private):
    """Only the exact prepared ingress port/template/socket delta may apply."""
    require(type(before) is dict and type(after) is dict
            and {k:v for k,v in before.items() if k != 'services'} == {k:v for k,v in after.items() if k != 'services'}
            and {k:v for k,v in before['services'].items() if k != 'ingress'} ==
                {k:v for k,v in after['services'].items() if k != 'ingress'}, 'site edge private Compose resources changed')
    original=before['services']['ingress']; candidate=after['services']['ingress']
    require(not candidate.get('ports') and {k:v for k,v in original.items() if k not in ('ports','volumes')} ==
            {k:v for k,v in candidate.items() if k not in ('ports','volumes')}, 'site edge private ingress settings changed')
    old={item['target']:item for item in original['volumes']}
    new={item['target']:item for item in candidate['volumes']}
    target='/etc/nginx/templates/default.conf.template'; socket_target='/run/homecloud-site-private'
    require(len(old)==len(original['volumes']) and len(new)==len(candidate['volumes'])
            and target in old and socket_target not in old and set(new)==set(old)|{socket_target}
            and all(new[key]==value for key,value in old.items() if key != target), 'site edge private mount set changed')
    for key,source,readonly in ((target,profile/'inner.conf.template',True),(socket_target,private,False)):
        mount=new[key]
        require(set(mount) <= {'type','target','source','read_only','bind'}
                and mount.get('type')=='bind' and mount.get('source')==str(source)
                and mount.get('read_only',False) is readonly
                and mount.get('bind')=={'create_host_path':False}, 'site edge private mount authority changed')
    return candidate


def site_edge_https_closed_probe(bindings, host, expected_sha):
    """Local same-endpoint TLS probe; never trust a bare unrelated 503."""
    import http.client
    endpoint=bindings['443/tcp'][0]
    address='127.0.0.1' if endpoint['HostIp']=='0.0.0.0' else endpoint['HostIp']
    connection=http.client.HTTPSConnection(address,int(endpoint['HostPort']),timeout=3,
                                           context=ssl._create_unverified_context())
    try:
        connection.request('GET','/',headers={'Host':host,'Accept':'text/html'})
        response=connection.getresponse();body=response.read(65537)
        require(response.status==503 and response.getheader('Retry-After')=='60'
                and response.getheader('Cache-Control')=='no-store'
                and (response.getheader('Content-Type') or '').startswith('text/html')
                and hashlib.sha256(body).hexdigest()==expected_sha, 'site edge closed public smoke differs')
    finally:
        connection.close()


def site_edge_private_probe(socket_directory,host):
    """Direct host-only Unix probe; never install a public health bypass."""
    import http.client
    import socket
    path=socket_directory/'ingress.sock'
    info=path.lstat()
    require(stat.S_ISSOCK(info.st_mode) and info.st_uid==ROOT_UID,'unqualified site edge private socket')
    class PrivateHTTP(http.client.HTTPConnection):
        def connect(self):
            self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
            self.sock.settimeout(self.timeout);self.sock.connect(str(path))
    connection=PrivateHTTP(host,timeout=3)
    try:
        connection.request('GET','/',headers={'Host':host,'Accept':'text/html'})
        response=connection.getresponse()
        require(response.status==200,'site edge private application smoke differs')
    finally:
        connection.close()
    require(os.path.samestat(info,path.lstat()),'site edge private probe socket changed')


class SignedSiteEdgeHandoff:
    """Operation adapter for the durable edge enrollment driver.

    Intentionally not wired to archive or CLI. The forward boundary is CLOSED
    PRIVATE_READY. This adapter does not publish an active app profile or open
    READY. All mutating Docker commands are scoped to exact ingress/edge only.
    """
    def __init__(self,config,deps,lock_fds):
        self.config=config;self.deps=deps;self.locks=lock_fds

    def context(self,receipt):
        return load_site_edge_handoff_profile(self.config,self.deps,self.locks,receipt)

    def output(self,args,timeout=60):
        return check_output(self.config,self.deps,args,timeout=timeout)

    def docker(self,*args,timeout=60):
        return self.output(docker_prefix(self.config)+list(args),timeout)

    def inspect(self,identity):
        require(type(identity) is str and HASH.fullmatch(identity),'unqualified site edge container ID')
        value=json.loads(self.docker('container','inspect','--format','{{json .}}',identity),object_pairs_hook=unique_upload_json)
        require(type(value) is dict and value.get('Id')==identity,'site edge container identity changed')
        return value

    def legacy_command(self,context):
        upload=read_upload_lifecycle_contract(self.config,context['installed'])
        return compose_command(self.config,upload_receipt=upload,include_site_edge=False)

    def private_command(self,context):
        legacy=self.legacy_command(context)
        cmd=legacy+['-f',str(context['profile']/'inner-overlay.yml')]
        before=json.loads(self.output(legacy+['config','--format','json']),object_pairs_hook=unique_upload_json)
        after=json.loads(self.output(cmd+['config','--format','json']),object_pairs_hook=unique_upload_json)
        candidate=site_edge_verify_private_compose(before,after,context['profile'],context['private'])
        return cmd,candidate

    def ingress_id(self,command):
        value=self.output(command+['ps','--all','-q','ingress'])
        require(not value or HASH.fullmatch(value),'ambiguous site edge ingress identity')
        return value or None

    def config_hash(self,command):
        fields=self.output(command+['config','--hash','ingress']).split()
        require(len(fields)==2 and fields[0]=='ingress' and HASH.fullmatch(fields[1]),'invalid site edge Compose hash')
        return fields[1]

    def check_ingress_owner(self,receipt,actual,config_hash):
        proof=receipt['enrollment']; legacy=proof['legacy_ingress']
        labels=actual.get('Config',{}).get('Labels',{})
        require(type(labels) is dict and labels.get('com.docker.compose.project')==proof['project']
                and labels.get('com.docker.compose.service')=='ingress'
                and labels.get('com.docker.compose.config-hash')==config_hash
                and labels.get('com.docker.compose.project.working_dir')==self.config['compose_project_dir']
                and actual.get('Image')==legacy['image_id'] and actual.get('Config',{}).get('Image')==legacy['image_ref'],
                'unowned site edge ingress container')
        verify_site_edge_container_manifest_descriptor(actual,legacy.get('manifest_descriptor'))

    def legacy_observation(self,receipt,context,identity,*,running,healthy=True):
        expected=receipt['enrollment']['legacy_ingress']
        actual=self.inspect(identity);self.check_ingress_owner(receipt,actual,expected['config_hash'])
        configured=actual['HostConfig'].get('PortBindings'); live=actual['NetworkSettings'].get('Ports')
        require(configured==expected['bindings'],'legacy site edge ingress configured ports differ')
        if running:
            require(actual['State'].get('Running') is True and actual['State'].get('Status')=='running'
                    and (not healthy or actual['State'].get('Health',{}).get('Status')=='healthy'),
                    'legacy site edge ingress not healthy')
            verify_site_edge_legacy_bindings(expected['bindings'],configured,live)
        else:
            require(actual['State'].get('Running') is False and actual['State'].get('Status') in ('created','exited')
                    and not any(live.values() if type(live) is dict else ()), 'legacy site edge ingress not stopped')
        return actual

    def outer_if_present(self,receipt,context,*,ownership_only=False):
        plan=site_edge_outer_plan(receipt,context)
        results=[]
        for selector in ('label='+SITE_EDGE_OPERATION_LABEL+'='+receipt['operation'],'name=^/'+plan['name']+'$'):
            value=self.docker('ps','--all','--no-trunc','--filter',selector,'--format','{{.ID}}')
            require(not value or HASH.fullmatch(value),'ambiguous reserved site edge owner')
            results.append(value)
        require(results[0]==results[1],'reserved site edge container not owned by operation')
        if not results[0]: return None
        actual=self.inspect(results[0]);running=actual['State'].get('Running')
        identity=verify_site_edge_outer_inspection(plan,actual,running=None if ownership_only else running)
        require(receipt['edge_container'] is None or receipt['edge_container']==identity,'site edge recorded owner changed')
        return actual

    def owned_edge_if_present(self,receipt):
        # Discovery for rollback only: exact static ownership may be established
        # even when the process failed or is restarting. Not a readiness proof.
        actual=self.outer_if_present(receipt,self.context(receipt),ownership_only=True)
        return actual['Id'] if actual else None

    def prove_prepared(self,receipt):
        context=self.context(receipt);old=receipt['enrollment']['legacy_ingress']['container_id']
        require(self.ingress_id(self.legacy_command(context))==old,'legacy site edge owner changed')
        self.legacy_observation(receipt,context,old,running=True)
        require(self.outer_if_present(receipt,context) is None,'unexpected outer before create intent')
        self.private_command(context)  # real Compose render before any stop
        require(not list(context['private'].iterdir()),'private socket directory not vacant')
        return True

    def create_edge(self,receipt):
        context=self.context(receipt);actual=self.outer_if_present(receipt,context)
        if actual is None:
            plan=site_edge_outer_plan(receipt,context)
            identity=self.docker(*site_edge_outer_create_args(plan),timeout=120)
            require(type(identity) is str and HASH.fullmatch(identity),'invalid created site edge identity')
            actual=self.outer_if_present(receipt,context)
            require(actual is not None and actual['Id']==identity,'created site edge owner differs')
        require(actual['State']['Status']=='created' and actual['State']['Running'] is False,
                'outer must be verified created and stopped before legacy stop')
        return actual['Id']

    def stop_legacy(self,receipt):
        context=self.context(receipt);outer=self.outer_if_present(receipt,context)
        require(outer is not None and outer['Id']==receipt['edge_container']
                and outer['State']['Status']=='created' and outer['State']['Running'] is False,
                'verified stopped outer missing before legacy stop')
        old=receipt['enrollment']['legacy_ingress']['container_id']
        require(self.ingress_id(self.legacy_command(context))==old,'legacy site edge owner changed')
        state=self.inspect(old)['State']['Running']
        require(type(state) is bool,'invalid legacy site edge state')
        self.legacy_observation(receipt,context,old,running=state)
        if state: self.docker('container','stop','--time','60',old,timeout=90)
        self.legacy_observation(receipt,context,old,running=False)
        return True

    def close_outer_and_probe(self,receipt,context,actual):
        require(actual['State']['Running'] is True,'outer not running for maintenance smoke')
        identity=actual['Id']
        deadline=time.monotonic()+15
        while True:
            try:
                start=self.docker('exec',identity,'cat','/run/homecloud-site-edge/START')
                require(re.fullmatch(r'[0-9a-f]{32}',start),'invalid outer start nonce')
                break
            except (Refusal,OSError,subprocess.SubprocessError):
                require(time.monotonic()<deadline,'site edge start nonce unavailable')
                require(self.outer_if_present(receipt,context)['Id']==identity,'outer changed before startup')
                time.sleep(.2)
        self.docker('exec',identity,'/bin/sh','/edge-control.sh','close',start)
        require(self.outer_if_present(receipt,context)['Id']==identity,'outer changed during gate closure')
        while True:
            try:
                site_edge_https_closed_probe(receipt['enrollment']['legacy_ingress']['bindings'],
                    self.config['public_host'],receipt['enrollment']['assets']['deploy/site-edge/maintenance.html'])
                break
            except OSError:
                require(time.monotonic()<deadline,'site edge closed listener unavailable')
                time.sleep(.2)
        require(self.docker('exec',identity,'cat','/run/homecloud-site-edge/START')==start,
                'outer restarted during closed smoke')

    def start_closed_edge(self,receipt):
        context=self.context(receipt);old=receipt['enrollment']['legacy_ingress']['container_id']
        self.legacy_observation(receipt,context,old,running=False)
        actual=self.outer_if_present(receipt,context)
        require(actual is not None and actual['Id']==receipt['edge_container'],'recorded site edge owner unavailable')
        if not actual['State']['Running']:
            self.docker('container','start',actual['Id'])
            actual=self.outer_if_present(receipt,context)
        self.close_outer_and_probe(receipt,context,actual)
        return True

    def private_observation(self,receipt,context,command,candidate,identity,*,healthy=False):
        actual=self.inspect(identity);self.check_ingress_owner(receipt,actual,self.config_hash(command))
        require(identity!=receipt['enrollment']['legacy_ingress']['container_id']
                and not actual['HostConfig'].get('PortBindings')
                and not any((actual['NetworkSettings'].get('Ports') or {}).values()),'private ingress has a public port')
        expected={item['target']:(item['source'],not item.get('read_only',False)) for item in candidate['volumes']}
        mounts=actual.get('Mounts')
        require(type(mounts) is list and all(item.get('Type')=='bind' for item in mounts)
                and len(mounts)==len(expected) and {item['Destination']:(item['Source'],item['RW']) for item in mounts}==expected,
                'private ingress mount authority changed')
        if healthy:
            require(actual['State'].get('Running') is True and actual['State'].get('Health',{}).get('Status')=='healthy',
                    'private ingress is not healthy')
        return actual

    def private_if_present(self,receipt):
        context=self.context(receipt);cmd,candidate=self.private_command(context);identity=self.ingress_id(cmd)
        if identity is None or identity==receipt['enrollment']['legacy_ingress']['container_id']: return None
        self.private_observation(receipt,context,cmd,candidate,identity)
        require(receipt['private_ingress'] is None or receipt['private_ingress']==identity,'private ingress owner changed')
        return identity

    def wait_healthy(self,identity):
        deadline=time.monotonic()+60
        while time.monotonic()<deadline:
            state=self.inspect(identity)['State']
            require(state.get('Running') is True and state.get('Status')=='running','site edge ingress failed to start')
            if state.get('Health',{}).get('Status')=='healthy': return
            time.sleep(1)
        raise Refusal('site edge ingress health expired')

    def start_private_ingress(self,receipt):
        context=self.context(receipt);outer=self.outer_if_present(receipt,context)
        require(outer is not None,'site edge outer missing')
        self.close_outer_and_probe(receipt,context,outer)
        cmd,candidate=self.private_command(context);identity=self.ingress_id(cmd)
        old=receipt['enrollment']['legacy_ingress']['container_id']
        if identity==old:
            self.legacy_observation(receipt,context,old,running=False)
            self.output(cmd+['up','--detach','--no-build','--no-deps','--force-recreate','ingress'],timeout=120)
            identity=self.ingress_id(cmd)
        require(identity is not None and identity!=old,'site edge private ingress not created')
        self.private_observation(receipt,context,cmd,candidate,identity)
        self.wait_healthy(identity)
        self.private_observation(receipt,context,cmd,candidate,identity,healthy=True)
        site_edge_private_probe(context['private'],self.config['public_host'])
        self.close_outer_and_probe(receipt,context,self.outer_if_present(receipt,context))
        return identity

    def verify_private_ready(self,receipt):
        context=self.context(receipt);outer=self.outer_if_present(receipt,context)
        require(outer is not None and receipt['phase']=='PRIVATE_READY','site edge closed outer unavailable')
        self.close_outer_and_probe(receipt,context,outer)
        cmd,candidate=self.private_command(context);identity=self.ingress_id(cmd)
        require(identity==receipt['private_ingress'],'private ingress owner changed before activation')
        self.private_observation(receipt,context,cmd,candidate,identity,healthy=True)
        site_edge_private_probe(context['private'],self.config['public_host'])
        verify_database_migrations(self.config,self.deps,context['installed'])
        self.close_outer_and_probe(receipt,context,self.outer_if_present(receipt,context))
        return True

    def remove_owned_edge(self,receipt):
        context=self.context(receipt);actual=self.outer_if_present(receipt,context,ownership_only=True)
        if actual is None: return True
        identity=actual['Id']
        if actual['State']['Running'] or actual['State'].get('Restarting'):
            # Closing the exact owned edge is preferred, but an unhealthy or
            # restarting owned edge must not prevent restoring legacy. The
            # durable admission fence stays in force. Reverify static ownership
            # before stopping the exact ID even if healthy close/probe fails.
            if actual['State']['Running'] and not actual['State'].get('Restarting'):
                try:
                    self.close_outer_and_probe(receipt,context,actual)
                except (Refusal,OSError,subprocess.SubprocessError):
                    pass
            observed=self.outer_if_present(receipt,context,ownership_only=True)
            require(observed is not None and observed['Id']==identity,'edge rollback ownership changed before stop')
            self.docker('container','stop','--time','10',identity,timeout=30)
        actual=self.outer_if_present(receipt,context,ownership_only=True)
        require(actual is not None and actual['Id']==identity and actual['State']['Running'] is False
                and actual['State'].get('Restarting') is False,
                'site edge stop not verified before removal')
        self.docker('container','rm',identity)
        require(self.outer_if_present(receipt,context,ownership_only=True) is None,'site edge outer removal not verified')
        return True

    def restore_legacy(self,receipt):
        context=self.context(receipt)
        require(self.outer_if_present(receipt,context) is None,'outer still owns site edge endpoint')
        cmd=self.legacy_command(context);identity=self.ingress_id(cmd)
        old=receipt['enrollment']['legacy_ingress']['container_id']
        # If the legacy recreate succeeded but the reply/journal advance was
        # lost, the legitimate restored owner has a NEW ID. Classify using the
        # recorded signed legacy config hash, then independently verify exact
        # image/project/working directory/ports before start or trust. Never
        # recreate an already recovered legacy container a second time.
        actual=self.inspect(identity) if identity is not None else None
        labels=actual.get('Config',{}).get('Labels',{}) if actual is not None else {}
        legacy_hash=receipt['enrollment']['legacy_ingress']['config_hash']
        if identity==old or (identity is not None and type(labels) is dict
                             and labels.get('com.docker.compose.config-hash')==legacy_hash):
            state=actual['State']['Running']
            require(type(state) is bool,'invalid legacy restore state')
            self.legacy_observation(receipt,context,identity,running=state,healthy=False)
            if not state:
                self.docker('container','start',identity)
            self.wait_healthy(identity)
        else:
            if identity is not None:
                private,candidate=self.private_command(context)
                self.private_observation(receipt,context,private,candidate,identity)
                require(receipt['private_ingress'] is None or receipt['private_ingress']==identity,
                        'rollback private ingress owner changed')
            self.output(cmd+['up','--detach','--no-build','--no-deps','--force-recreate','ingress'],timeout=120)
            identity=self.ingress_id(cmd)
            require(identity is not None,'legacy ingress not recreated')
            self.wait_healthy(identity)
        self.legacy_observation(receipt,context,identity,running=True)
        smoke_https(self.config,self.deps)
        require(self.outer_if_present(receipt,context) is None,'outer unexpectedly reappeared during rollback')
        return identity

def start_active_site_edge(config,deps,edge,handler):
    intent=edge['intent'];actual=handler.outer_if_present(intent,edge)
    require(actual is not None,'active site edge exact owner missing')
    if not actual['State']['Running']:
        # This precise signed standalone edge is expected to survive restarts.
        # Starting it cannot publish READY: its startup always clears the nonce.
        handler.docker('container','start',actual['Id'])
        actual=handler.outer_if_present(intent,edge)
    require(actual is not None and actual['Id']==intent['edge_container'] and actual['State']['Running'] is True,
            'active site edge exact public owner unavailable')
    return actual


def close_active_site_edge(config,deps,*,lock_fds=None):
    """Signed host-only fail-closed barrier before an application stop.

    Never stop/remove the edge. Closing is safe/idempotent even during rollback;
    it cannot authorize a storage mutation or reopen admission. A failed gate
    prevents the ordinary stop path from proceeding.
    """
    edge=qualified_active_site_edge(config,deps=deps)
    if edge is None: return False
    if lock_fds is not None: verify_ssd_rollback_locks(lock_fds)
    handler=SignedSiteEdgeHandoff(config,deps,lock_fds)
    actual=start_active_site_edge(config,deps,edge,handler)
    with timed_update_stage('PUBLIC_CLOSE'):
        handler.close_outer_and_probe(edge['intent'],edge,actual)
    return True


def require_site_edge_host_idle(lock_fds, *, nas_state=None, capture_state=None):
    require(capture_state is None or (nas_state is None and type(capture_state) is dict and capture_state.get('phase')=='committing'),
            'site edge NFS capture readiness requires exact committing intent')
    verify_ssd_rollback_locks(lock_fds)
    assert_no_foreign_operation(**({"nas_state":nas_state} if nas_state is not None else
                                 {"capture_state":capture_state} if capture_state is not None else {}))
    if capture_state is not None:
        journal,_=capture_verify_publication(CONFIG_PATH.parent/'maintenance',capture_state)
        require(not _nfs_profile_present(journal),'site edge NFS capture inner journal remains')
    require(not journal_exists() and not any(os.path.lexists(path) for path in (
        checkpoint_intent(),BASE_DIR/'status'/'archiving.json',site_edge_pending_path(),
    )), 'site edge host maintenance remains active')
    path=BASE_DIR/'status'/'current.json'
    if os.path.lexists(path):
        status=read_json_root(path,0o640,GID,4096,(1,2))
        require(status.get('format')==STATUS_FORMAT and (status.get('status')=='STOP'
                or (status.get('status'),status.get('phase'))==('INSTALLED','COMPLETE')),
                'site edge current update is not terminal')


def site_edge_verify_public_after_open(config,deps,edge):
    binding=edge['intent']['enrollment']['legacy_ingress']['bindings']['443/tcp'][0]
    bind=ipaddress.IPv4Address(binding['HostIp']);address='127.0.0.1' if bind.is_unspecified else str(bind)
    for _ in range(3):
        manual_open=site_edge_manual_open(edge['manual'])
        try:
            if manual_open:
                status=deps.smoke_get('https://'+address+':'+binding['HostPort']+'/',config['public_host'])
                require(status==200,'site edge public endpoint did not resume')
            else:
                site_edge_https_closed_probe(edge['intent']['enrollment']['legacy_ingress']['bindings'],
                     config['public_host'],edge['intent']['enrollment']['assets']['deploy/site-edge/maintenance.html'])
        except (Refusal,OSError,subprocess.SubprocessError):
            if site_edge_manual_open(edge['manual'])!=manual_open:continue
            raise
        if site_edge_manual_open(edge['manual'])==manual_open:return
    raise Refusal('site edge manual state changed during public readiness smoke')



def open_active_site_edge(config,deps,lock_fds,*,nas_state=None,capture_state=None):
    """Open the host READY gate only for exact signed, healthy current boot.

    Manual closure is independent at the outer request gate; the host never
    resets it when opening READY. The generation/nonce record is ephemeral.
    """
    edge=qualified_active_site_edge(config,deps=deps)
    if edge is None: return False
    require_site_edge_host_idle(lock_fds,**({"nas_state":nas_state,"capture_state":capture_state} if capture_state is not None else
                                           {"nas_state":nas_state} if nas_state is not None else {}))
    installed,payload=read_installed_lock()
    require(edge['installed']==installed and verify_local_deployment(config,deps,load_public_key())==(installed,payload),
            'site edge installed authority differs from active application')
    manifest=installed['manifest_sha256'];intent=edge['intent'];handler=SignedSiteEdgeHandoff(config,deps,lock_fds)
    actual=start_active_site_edge(config,deps,edge,handler);identity=actual['Id']
    start=handler.docker('exec',identity,'cat','/run/homecloud-site-edge/START')
    require(re.fullmatch(r'[0-9a-f]{32}',start),'invalid active site edge boot nonce')
    project,runtime_hash=verify_recovery_runtime(config,load_public_key(),signed_updates=True)
    require(project==intent['enrollment']['project'],'site edge active app project changed')
    proof=qualify_upload_runtime(config,deps,installed,project)
    require(proof['manifest_sha256']==manifest and proof['runtime_sha256']==runtime_hash,
            'site edge application health differs from generation')
    if capture_state is not None:capture_verify_ready_runtime(config,deps,installed,project,proof,capture_state)
    verify_database_migrations(config,deps,installed)
    site_edge_private_probe(edge['private'],config['public_host'])
    require(qualify_upload_runtime(config,deps,installed,project)==proof
            and read_installed_lock()==(installed,payload)
            and qualified_active_site_edge(config,deps=deps)==edge,
            'site edge signed application authority changed during health check')
    if capture_state is not None:capture_verify_ready_runtime(config,deps,installed,project,proof,capture_state)
    require_site_edge_host_idle(lock_fds,**({"nas_state":nas_state,"capture_state":capture_state} if capture_state is not None else
                                           {"nas_state":nas_state} if nas_state is not None else {}))
    require(handler.outer_if_present(intent,edge)['Id']==identity
            and handler.docker('exec',identity,'cat','/run/homecloud-site-edge/START')==start,
            'site edge active boot changed during private smoke')
    marker=start+' '+manifest
    try:
        # Reading the existing positive record avoids rewriting at every timer
        # tick; a missing/invalid record is not an open permission.
        observed=handler.docker('exec',identity,'cat','/run/homecloud-site-edge/READY')
    except (Refusal,OSError,subprocess.SubprocessError): observed=''
    try:
        if observed != marker:
            handler.docker('exec',identity,'/bin/sh','/edge-control.sh','open',start,manifest)
        require(handler.docker('exec',identity,'cat','/run/homecloud-site-edge/READY')==marker
                and handler.outer_if_present(intent,edge)['Id']==identity
                and handler.docker('exec',identity,'cat','/run/homecloud-site-edge/START')==start,
                'site edge READY generation or boot differs')
        site_edge_verify_public_after_open(config,deps,edge)
        if capture_state is not None:
            require(qualify_upload_runtime(config,deps,installed,project)==proof,'NFS capture ready application changed after edge open')
            capture_verify_ready_runtime(config,deps,installed,project,proof,capture_state)
        require_site_edge_host_idle(lock_fds,**({"nas_state":nas_state,"capture_state":capture_state} if capture_state is not None else
                                           {"nas_state":nas_state} if nas_state is not None else {}))
    except (Refusal,OSError,subprocess.SubprocessError):
        # If the boot already changed, its independent startup closes READY.
        # Never pass a fresh unverified nonce in a failed readiness operation.
        try: handler.docker('exec',identity,'/bin/sh','/edge-control.sh','close',start)
        except (Refusal,OSError,subprocess.SubprocessError): pass
        raise
    return True


def request_site_edge_rollback(lock_fds, receipt, operations):
    """Record rollback including exactly re-observed, previously uncertain IDs."""
    if receipt['phase'] in SITE_EDGE_ROLLBACK_PHASES:
        return receipt
    discovered={}
    if receipt['phase'] == 'EDGE_CREATE_INTENT':
        value=operations.owned_edge_if_present(receipt)
        if value is not None:
            require(type(value) is str and HASH.fullmatch(value),'unverified edge ownership during rollback')
            discovered['edge_container']=value
    if receipt['phase'] == 'PRIVATE_START_INTENT':
        value=operations.private_if_present(receipt)
        if value is not None:
            require(type(value) is str and HASH.fullmatch(value),'unverified private ingress during rollback')
            discovered['private_ingress']=value
    return advance_site_edge_enrollment_intent(lock_fds,receipt,'ROLLBACK_INTENT',**discovered)


def drive_site_edge_enrollment(config,deps,lock_fds,operations,*,rollback=False):
    """Durable cutover/rollback sequence; explicit operation adapters only.

    This is not a CLI or archive entrypoint. A future adapter must bind the exact
    signed profile and observe container/port/health authority on each callback,
    including replay after a lost command reply. Journal errors never authorize
    next actions. PRIVATE_READY is still CLOSED and not an active installation.
    """
    require(type(rollback) is bool,'invalid site edge recovery direction')
    receipt=read_site_edge_enrollment_intent()
    require_site_edge_recovery_exclusive(lock_fds,receipt)
    if rollback:
        receipt=request_site_edge_rollback(lock_fds,receipt,operations)
    for _ in range(16):
        require_site_edge_recovery_exclusive(lock_fds,receipt)
        phase=receipt['phase']
        if phase == 'PRIVATE_READY':
            return receipt
        if phase == 'LEGACY_RESTORED':
            return retire_site_edge_rollback(config,deps,lock_fds,receipt)
        if phase in SITE_EDGE_ROLLBACK_PHASES:
            if phase == 'ROLLBACK_INTENT':
                require(operations.remove_owned_edge(receipt) is True,'owned edge removal not verified')
                receipt=advance_site_edge_enrollment_intent(lock_fds,receipt,'EDGE_RELEASED')
            elif phase == 'EDGE_RELEASED':
                receipt=advance_site_edge_enrollment_intent(lock_fds,receipt,'LEGACY_RESTORE_INTENT')
            elif phase == 'LEGACY_RESTORE_INTENT':
                restored=operations.restore_legacy(receipt)
                require(type(restored) is str and HASH.fullmatch(restored),'restored legacy ingress not verified')
                receipt=advance_site_edge_enrollment_intent(lock_fds,receipt,'LEGACY_RESTORED',restored_ingress=restored)
            else:
                raise Refusal('unknown site edge rollback phase')
            continue
        # Any operational refusal after a durable intent is recoverable via a
        # separately durable rollback intent. Errors writing/reading the journal
        # itself are not caught here and cannot authorize further side effects.
        observed={}
        try:
            if phase == 'ADMISSION_CLOSED':
                require(operations.prove_prepared(receipt) is True,'site edge preparation not verified')
            elif phase == 'LEGACY_STOP_INTENT':
                require(operations.stop_legacy(receipt) is True,'legacy ingress stop not verified')
            elif phase == 'EDGE_CREATE_INTENT':
                identity=operations.create_edge(receipt)
                require(type(identity) is str and HASH.fullmatch(identity),'created edge not verified')
                observed['edge_container']=identity
            elif phase == 'EDGE_START_INTENT':
                require(operations.start_closed_edge(receipt) is True,'edge closed/port ownership not verified')
            elif phase == 'PRIVATE_START_INTENT':
                identity=operations.start_private_ingress(receipt)
                require(type(identity) is str and HASH.fullmatch(identity),'private ingress not verified')
                observed['private_ingress']=identity
            else:
                require(phase in ('LEGACY_STOPPED','EDGE_CREATED','EDGE_CLOSED'),'unknown site edge forward phase')
        except (Refusal,OSError,subprocess.SubprocessError):
            receipt=request_site_edge_rollback(lock_fds,receipt,operations)
            continue
        receipt=advance_site_edge_enrollment_intent(lock_fds,receipt,
            SITE_EDGE_FORWARD_TRANSITIONS[phase],**observed)
    raise Refusal('site edge recovery phase bound exhausted')

def site_edge_generation_rolled_back(identity):
    attempts=CONFIG_PATH.parent/'site-edge'/'attempts'
    if not os.path.lexists(attempts): return False
    verify_deployment_parents(attempts);verify_deployment_directory(attempts,evidence=True)
    for path in attempts.iterdir():
        if not re.fullmatch(r'[0-9a-f]{32}\.json',path.name): continue
        value=json.loads(read_upload_config_bytes(path,0o600,16384),object_pairs_hook=unique_upload_json)
        require(type(value) is dict and value.get('format')=='homecloud-site-edge-terminal-v1'
                and value.get('outcome')=='ROLLED_BACK','invalid site edge terminal attempt')
        intent=validate_site_edge_intent(value.get('intent'))
        require(path.name==intent['operation']+'.json' and intent['phase']=='LEGACY_RESTORED',
                'invalid site edge rollback attempt identity')
        if intent['enrollment']['manifest_sha256']==identity: return True
    return False


def reconcile_site_edge_after_archive(config,deps,lock_fds):
    """Independent edge activation after the stock signed transition retires.

    This is the existing signed archive timer, not another Compose service.
    Pending intent takes priority over ordinary archival admission. A proven
    rolled-back cutover preserves the original public app; do not loop through
    a failed port cutover on every timer tick of that same generation.
    """
    verify_ssd_rollback_locks(lock_fds)
    pending=os.path.lexists(site_edge_pending_path())
    active=os.path.lexists(site_edge_active_path())
    if active and not pending:
        return open_active_site_edge(config,deps,lock_fds)
    if not pending:
        if not os.path.lexists(installed_lock_path()):return False
        installed,payload=read_installed_lock()
        if not site_edge_generation_supported(installed):return False
        if site_edge_generation_rolled_back(installed['manifest_sha256']):return False
        # All qualification and drain occur while the original public ingress
        # is still healthy. Existing active uploads may postpone enrollment;
        # the ordinary archive timer retries without disrupting those uploads.
        try:
            proof=qualify_site_edge_enrollment_after_update(config,deps,lock_fds)
        except (Refusal,OSError,subprocess.SubprocessError):
            # This qualification is read-only and precedes durable ownership.
            # Keep the working legacy ingress and allow the ordinary archive
            # timer to refresh the independently verified signed candidate.
            # Once either authority exists, even as a broken symlink, exact
            # reconciliation must succeed instead of deferring the failure.
            if any(os.path.lexists(path) for path in (site_edge_pending_path(),site_edge_active_path())):raise
            print('SITE_EDGE_ENROLLMENT_DEFERRED',file=sys.stderr)
            return False
        begin_site_edge_enrollment_intent(config,deps,lock_fds,proof)
    operations=SignedSiteEdgeHandoff(config,deps,lock_fds)
    result=drive_site_edge_enrollment(config,deps,lock_fds,operations)
    if result.get('outcome')=='ROLLED_BACK':
        print('SITE_EDGE_ENROLLMENT_ROLLED_BACK',file=sys.stderr)
        return False
    require(result.get('phase')=='PRIVATE_READY','site edge did not reach closed private readiness')
    try:
        publish_site_edge_active(config,deps,lock_fds,result,operations)
    except (Refusal,OSError,subprocess.SubprocessError):
        # A fresh operational refusal after PRIVATE_READY but before durable
        # ACTIVE must restore the exact original public topology, not strand a
        # recoverable maintenance page. If publication may have happened (even
        # a broken/uncertain path), never roll it back to legacy implicitly.
        if os.path.lexists(site_edge_active_path()):raise
        require_site_edge_recovery_exclusive(lock_fds,result)
        outcome=drive_site_edge_enrollment(config,deps,lock_fds,operations,rollback=True)
        require(outcome.get('outcome')=='ROLLED_BACK','site edge pre-active rollback did not finish')
        print('SITE_EDGE_ENROLLMENT_ROLLED_BACK',file=sys.stderr)
        return False
    return open_active_site_edge(config,deps,lock_fds)


def maybe_reconcile_site_edge_after_archive(deps,lock_fds):
    if any(os.path.lexists(path) for path in (site_edge_pending_path(),site_edge_active_path(),installed_lock_path())):
        return reconcile_site_edge_after_archive(load_config(),deps,lock_fds)
    return False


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


def archive_path_proven_absent(path):
    """Only ENOENT below a verified existing ancestor proves no owned work.

    Do not let lexists()/exists() turn an inaccessible or symlinked parent
    into a positive absence proof for the timer shortcut.
    """
    try:
        info = path.lstat()
    except FileNotFoundError:
        parent = path.parent
        while True:
            try:
                verify_deployment_directory(parent)
            except FileNotFoundError:
                require(parent != parent.parent, 'archive state root missing')
                parent = parent.parent
                continue
            verify_deployment_parents(parent)
            return True
    # Retention pairs can be incomplete, but a present unsafe member is
    # still ambiguous rather than evidence for the shortcut.
    verify_deployment_parents(path)
    require(info.st_uid == ROOT_UID and not stat.S_IMODE(info.st_mode) & 0o7022,
            'unsafe present archive state')
    if stat.S_ISDIR(info.st_mode):
        verify_deployment_directory(path)
    else:
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                'unsafe present archive state')
    return False


def ssd_archive_no_work(config, descriptors, identity):
    """Read-only fast path: no receipt rotation or eligible retention work.

    This is not a runtime qualification, does not cache authority, and may
    not authorize any repair, deletion, or publication. Uncertain observations
    retain the normal qualified archive path. The caller still reconciles the
    NFS writer, site edge, and separately qualified release discovery.
    """
    try:
        # The request directory is intentionally group-writable by the
        # backend. Validate its exact installer contract instead of treating
        # an inaccessible parent as an absent request.
        for directory in (BASE_DIR, BASE_DIR / 'status'):
            verify_deployment_parents(directory)
            verify_deployment_directory(directory)
        inbox = BASE_DIR / 'inbox'
        info = inbox.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == ROOT_UID
                and info.st_gid == GID and stat.S_IMODE(info.st_mode) == 0o770
                and inbox.resolve(strict=True) == inbox, 'unsafe archive inbox')
        if hasattr(os, 'listxattr'):
            require(not any(attr in ('system.posix_acl_access', 'system.posix_acl_default')
                            for attr in os.listxattr(inbox, follow_symlinks=False)),
                    'unsafe archive inbox ACL')
        pending = (journal_path(), checkpoint_intent(), BASE_DIR / 'status/current.json',
                   BASE_DIR / 'status/archiving.json', ssd_retention_path(),
                   failed_retention_path(), retention_registry_path(), site_edge_pending_path(),
                   nas_pending_state())
        if not all(archive_path_proven_absent(path) for path in pending):
            return False
        try:
            (inbox / 'request.json').lstat()
            return False
        except FileNotFoundError:
            require(os.path.samestat(info, inbox.lstat()), 'archive inbox changed')
        verify_ssd_retention_idle(descriptors)

        def missing_pair(candidate):
            paths = (*ssd_retention_roots(config, candidate).values(),
                     ssd_terminal_receipt_path({'candidate': candidate}),
                     ssd_retired_journal_path({'candidate': candidate}))
            return any([archive_path_proven_absent(path) for path in paths])

        # Mirror cleanup_ssd_retention's no-registry/no-predecessor decision.
        # A present retired journal is still validated exactly; if it is
        # invalid/uncertain the normal qualification/retry path handles it.
        if not missing_pair(identity):
            entry, _ = read_ssd_retired_entry(identity)
            if not missing_pair(entry['previous']):
                return False
        # A backend can submit a request without taking the host's locks.
        # Recheck the idle barrier after retention discovery as well.
        verify_ssd_retention_idle(descriptors)
        return True
    except (Refusal, OSError, ValueError, TypeError, KeyError):
        return False


def archive(deps, *, ssd_channel=None):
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
        if os.path.lexists(site_edge_pending_path()):
            reconcile_site_edge_after_archive(load_config(),deps,lock_fds)
            return
        if os.path.lexists(checkpoint_intent()):
            if dispatch_bound_ssd_recovery(load_config(), deps, lock_fds):
                return
        if ssd_channel is not None and _nfs_profile_present(nas_pending_state()):
            nas_reconcile_pending(load_config(),deps,lock_fds);return
        if (NFS_APPEND_RUNTIME_ENABLED and _nfs_profile_present(CONFIG_PATH.parent/EXTERNAL_NFS_APPEND_PROFILE_NAME)
                and not journal_exists() and not os.path.lexists(checkpoint_intent())):
            # Register only a writer that actually restarted via Docker's
            # existing policy after boot. Never launch an absent one: the
            # operator may deliberately have retired it before a safe remount.
            # Failure denies v3 writes only; ordinary receipt rotation proceeds.
            try:
                cfg=load_config();key=load_public_key();installed,payload=read_installed_lock()
                verify_ssd_rollback_locks(lock_fds);assert_no_foreign_operation()
                require(verify_local_deployment(cfg,deps,key)==(installed,payload),'writer cold-boot signed source changed')
                project,_=verify_recovery_runtime(cfg,key,signed_updates=True)
                binding=qualified_external_compose(cfg,installed)
                register_qualified_append_generation(cfg,deps,installed,project,binding)
            except (Refusal,OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError):
                print('NFS_APPEND_WRITER_OFFLINE_OR_REQUIRES_RETIREMENT',file=sys.stderr)
        if ssd_channel is not None:
            config = load_config()
            check_ssd_setup(config, ssd_channel)
            verify_ssd_rollback_locks(lock_fds)
            require(not os.path.lexists(checkpoint_intent()) and not journal_exists(),
                    'interrupted SSD TEST update requires reconciliation')
            assert_no_foreign_operation()
            installed, installed_payload = read_installed_lock()
            key = load_public_key()
            deployment, payload = verify_local_deployment(config, deps, key)
            require((deployment, payload) == (installed, installed_payload),
                    'SSD installed signature differs from deployment')
            if ssd_archive_no_work(config, lock_fds, installed['manifest_sha256']):
                # No receipt/retention action can follow this branch. Site
                # edge recovery retains its full signed/healthy boot checks.
                maybe_reconcile_site_edge_after_archive(deps,lock_fds)
                return
            project, _ = verify_recovery_runtime(config, key, signed_updates=True)
            upload = require_qualified_ssd_update_source(config, deps, installed, deployment, project)
        else:
            assert_upload_lifecycle_off()
            if checkpoint_intent().exists():
                if recover_checkpoint(load_config(), deps, lock_fds):
                    return
            assert_no_foreign_operation()

            if journal_exists():
                config = load_config()
                if not recover_bundle(config, deps):
                    recover_transaction(config, deps)
                return

            if failed_retention_path().exists():
                retry_failed_retention_cleanup()

            if retention_registry_path().exists():
                retry_retention_cleanup(
                    load_config(), deps, load_public_key(),
                )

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

        def rotate_ssd():
            if ssd_channel is not None:
                retry_ssd_retention_cleanup(config, deps, key, lock_fds, (deployment, payload), upload)

        if not status_path.exists():
            if not marker_path.exists():
                maybe_reconcile_site_edge_after_archive(deps,lock_fds)
                rotate_ssd()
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
            maybe_reconcile_site_edge_after_archive(deps,lock_fds)
            rotate_ssd()
            return
        receipt = read_json_root(status_path, 0o640, GID, 4096, (1, 2))
        require(set(receipt) - {'reasonCode'} == {'format', 'status', 'manifestSha256', 'phase', 'updatedAt'} and
                ('reasonCode' not in receipt or
                 (type(receipt['reasonCode']) is str and receipt['reasonCode'] in REASON_CODES)) and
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
        maybe_reconcile_site_edge_after_archive(deps,lock_fds)
        rotate_ssd()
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


def verify_recovery_runtime(config, public_der, *, signed_updates=False):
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
            and key not in values
            and (
                key in SHARE_POLICY_KEYS
                or key in RECOVERY_RUNTIME_KEYS
                and re.fullmatch(
                    r'[A-Za-z0-9_./:@=+,-]+', value
                ) is not None
            ),
            'invalid recovery runtime environment',
        )

        values[key] = (
            decode_share_runtime_value(key, value)
            if key in SHARE_POLICY_KEYS else value
        )

    validate_runtime_share_policy(values)

    require(
        RECOVERY_RUNTIME_KEYS.issubset(values),
        'incomplete recovery runtime environment',
    )

    require(
        values['UPDATE_CHANNEL'] == 'release' or
        (signed_updates and values['UPDATE_CHANNEL'] == 'test'),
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
            and mount.get('type') in ('bind', 'volume')
            and type(mount.get('read_only', False)) is bool,
            'unsupported recovery mount: ' + role,
        )

        target = recovery_mount_path(mount.get('target'))
        if mount.get('type') == 'volume':
            require(role in ('backend', 'preview-worker') and target == '/run/homecloud-preview'
                    and mount.get('source') == 'preview_ipc'
                    and mount.get('read_only', False) == (role == 'backend'),
                    'invalid recovery IPC volume')
            source = 'volume:' + runtime['COMPOSE_PROJECT_NAME'] + '_preview_ipc'
        else:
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
        if (role == 'preview-worker' and mount.get('Type') == 'tmpfs'
                and mount.get('Destination') == '/tmp'):
            continue
        require(
            type(mount) is dict
            and (mount.get('Type') == 'bind' or (
                mount.get('Type') == 'volume'
                and role in ('backend', 'preview-worker')
                and mount.get('Destination') == '/run/homecloud-preview'
            ))
            and type(mount.get('RW')) is bool,
            'unsupported actual recovery mount: ' + role,
        )

        target = recovery_mount_path(
            mount.get('Destination')
        )

        source = ('volume:' + mount.get('Name', '') if mount.get('Type') == 'volume'
                  else recovery_mount_path(mount.get('Source')))

        require(
            target not in actual,
            'duplicate actual recovery mount: ' + role,
        )

        actual[target] = (source, mount['RW'])

    require(
        actual == expected,
        'actual recovery mount mismatch: ' + role,
    )


def verify_recovery_services(config, deps, installed, project, roles=None):
    """Operational runtime verification; SSD ON remains inhibited."""
    receipt = read_upload_lifecycle_contract()
    require(receipt['mode'] == 'off',
            'SSD ON: update/recovery lifecycle is not qualified')

    # Historical OFF deployments may predate the signed SSD compatibility
    # checker. Preserve their existing inspection without allowing a failed
    # or modified modern checker to fall back to the historical path.
    if 'deploy/user/update-compatibility.py' in installed.get('source_files', {}):
        compatibility = load_signed_module(
            config, installed, 'update-compatibility.py')
        if 'require_upload_lifecycle_off' in compatibility:
            require(callable(compatibility['require_upload_lifecycle_off']),
                    'invalid signed SSD OFF verification capability')
            qualify_upload_runtime(
                config, deps, installed, project, roles=roles,
                expected_receipt=receipt)
            return

    _inspect_recovery_services(config, deps, installed, project, roles)
    require(read_upload_lifecycle_contract() == receipt,
            'upload runtime authority changed during legacy inspection')


def qualify_upload_runtime(config, deps, installed, project, *,
                           roles=None, expected_receipt=None, prepared_backend=False,
                           forward_database=None, forward_service=None, capture_startup=False):
    """Read-only runtime evidence; caller must hold a verified installed lock.

    This is not a recovery or update admission and does not probe kernel binds.
    No receipt is persisted and the operational SSD ON barrier stays in force.
    """
    require(type(prepared_backend) is bool and (not prepared_backend or (
        type(roles) in (tuple, list) and tuple(roles) == ('backend',)
        and type(expected_receipt) is dict and expected_receipt.get('mode') == 'on')),
        'prepared backend inspection requires a bound SSD ON receipt')
    require(forward_database is None or (
        forward_database in ("prepare", "reconcile") and
        not prepared_backend and roles in (('db',), ['db'])
        and type(expected_receipt) is dict and expected_receipt.get('mode') == 'on'),
        'forward DB inspection requires a bound SSD ON receipt')
    require(forward_service is None or (
        forward_service in ('prepare', 'reconcile') and forward_database is None
        and not prepared_backend and type(roles) in (tuple, list) and len(roles) == 1
        and roles[0] in (*SSD_APP_ROLES, 'ingress')
        and type(expected_receipt) is dict and expected_receipt.get('mode') == 'on'),
        'invalid SSD forward service inspection bound SSD ON receipt')
    require(type(capture_startup) is bool and (not capture_startup or (
        not prepared_backend and forward_database is None and forward_service is None
        and type(roles) in (tuple,list) and len(roles)==1 and roles[0] in ('db',*SSD_APP_ROLES,'ingress')
        and type(expected_receipt) is dict and expected_receipt.get('mode')=='on')),
        'invalid capture startup runtime inspection scope')
    root = Path(config['compose_project_dir'])
    require(root.is_absolute() and str(root) == config['compose_project_dir']
            and root.resolve(strict=True) == root and root.is_dir(),
            'invalid upload runtime deployment root')
    require(config['runtime_env'] == str(CONFIG_PATH.parent / 'runtime.env')
            and config['docker_config'] == str(CONFIG_PATH.parent / 'docker'),
            'unexpected upload runtime authority')
    manifest = installed.get('manifest_sha256')
    require(type(manifest) is str and HASH.fullmatch(manifest),
            'invalid upload runtime manifest identity')
    compose_file_paths(config)
    receipt = read_upload_lifecycle_contract(config, installed)
    require(expected_receipt is None or receipt == expected_receipt,
            'upload runtime authority changed before inspection')
    raw = read_deployment_file(env_path(config), 0o600)
    require(parse_runtime_values(raw).get('COMPOSE_PROJECT_NAME') == project,
            'upload runtime project mismatch')
    evidence = _inspect_recovery_services(
        config, deps, installed, project, roles, upload_receipt=receipt,
        **({"prepared_backend": True} if prepared_backend else {}),
        **({"forward_database": forward_database} if forward_database else {}),
        **({"forward_service": forward_service} if forward_service else {}),
        **({"capture_startup":True} if capture_startup else {}))
    require(read_upload_lifecycle_contract(config, installed) == receipt
            and read_deployment_file(env_path(config), 0o600) == raw,
            'upload runtime authority changed during inspection')
    return {'manifest_sha256': manifest,
            'runtime_sha256': hashlib.sha256(raw).hexdigest(),
            'project': project, 'upload': receipt, 'containers': evidence}


def verify_upload_container_env(config, deps, docker, role, container, service, *,
                                prepared_backend=False):
    """Inspect SSD variables only; never return the container's secret env."""
    def scoped(key):
        return key.startswith(('UPLOAD_SSD_', 'HOMECLOUD_EXTERNAL_'))

    expected = service.get('environment', {})
    require(type(expected) is dict, 'invalid upload runtime environment contract')
    expected = {key: value for key, value in expected.items()
                if scoped(key)}
    entries = json.loads(check_output(config, deps, docker + [
        'container', 'inspect', '--format', '{{json .Config.Env}}', container]))
    require(type(entries) is list and all(type(item) is str for item in entries),
            'invalid actual upload runtime environment: ' + role)
    if prepared_backend:
        declared = service.get('environment', {})
        runtime = {}
        for item in entries:
            key, separator, value = item.partition('=')
            require(key and key not in runtime and (separator or (
                key in SHARE_POLICY_KEYS and key in declared and declared[key] is None)),
                'invalid prepared backend startup environment')
            runtime[key] = value if separator else None
        require(all(runtime.get(key) == value for key, value in declared.items())
                and not (set(runtime) & {
                    'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
                    'HOMECLOUD_ROOT_FENCE_FD', 'HOMECLOUD_MAINTENANCE_REQUIRED',
                }), 'prepared backend startup environment does not match signed Compose')
    actual = {}
    for item in entries:
        key, separator, value = item.partition('=')
        if scoped(key):
            require(separator == '=' and key not in actual,
                    'duplicate or invalid actual upload environment: ' + role)
            actual[key] = value
    require(actual == expected, 'actual upload environment mismatch: ' + role)


def verify_prepared_ssd_backend_state(config, deps, docker, container):
    """Qualify exact command, identity, zero previous starts and restart=no."""
    template = '\n'.join('{{json .' + field + '}}' for field in (
        'Id', 'Config.Hostname', 'Config.User', 'Config.Entrypoint', 'Config.Cmd',
        'HostConfig.RestartPolicy', 'HostConfig.Privileged', 'RestartCount',
        'State.Status', 'State.Running', 'State.Paused', 'State.Restarting',
        'State.Dead', 'State.Pid', 'State.StartedAt',
    ))
    lines = check_output(config, deps, docker + [
        'container', 'inspect', '--format', template, container,
    ]).splitlines()
    try:
        values = [json.loads(line) for line in lines]
    except (ValueError, RecursionError) as error:
        raise Refusal('invalid prepared backend inspection') from error
    require(len(values) == 15, 'incomplete prepared backend inspection')
    expected = [
        container, container[:12], '1001:65533',
        ['sh', '/run/homecloud/startup-gate.sh', 'backend'], ['node', 'dist/main.js'],
        {'Name': 'no', 'MaximumRetryCount': 0}, False, 0,
        'created', False, False, False, False, 0,
    ]
    require(type(values[7]) is int and type(values[13]) is int
            and all(type(values[index]) is bool for index in (6, 9, 10, 11, 12))
            and type(values[5]) is dict and type(values[5].get('MaximumRetryCount')) is int
            and values[:14] == expected
            and type(values[14]) is str
            and re.fullmatch(r'0001-01-01T00:00:00(?:\.0+)?Z', values[14]),
            'prepared SSD backend is not the exact never-started nonrestarting container')


def verify_ssd_forward_db_state(config, deps, docker, container, *, allow_prepared_restart=False):
    return verify_ssd_forward_service_state(
        config, deps, docker, container, 'db', allow_prepared_restart=allow_prepared_restart)


def verify_ssd_forward_service_state(config, deps, docker, container, role, *,
                                     allow_prepared_restart=False,capture_restart=None):
    """Accept only never-started or uninterrupted running candidates."""
    require(role in ('db', *SSD_APP_ROLES, 'ingress') and (capture_restart is None or (
            not allow_prepared_restart and capture_restart in ('no','unless-stopped'))), 'invalid SSD process role')
    template = '\n'.join('{{json .' + field + '}}' for field in (
        'Id', 'Config.Entrypoint', 'Config.Cmd', 'HostConfig.RestartPolicy',
        'HostConfig.Privileged', 'RestartCount', 'State',
    ))
    lines = check_output(config, deps, docker + [
        'container', 'inspect', '--format', template, container,
    ], timeout=10).splitlines()
    try:
        identity, entrypoint, command, restart, privileged, count, state = [
            json.loads(line) for line in lines]
    except (ValueError, RecursionError) as error:
        raise Refusal('invalid SSD forward database inspection') from error
    if role in ('db', 'backend'):
        require(entrypoint == ['sh', '/run/homecloud/startup-gate.sh', role]
                and command == (['postgres'] if role == 'db' else ['node', 'dist/main.js']),
                'SSD forward storage service command differs')
    if role == 'backend':
        target = check_output(config, deps, docker + [
            'container', 'inspect', '--format', '{{.Config.Hostname}} {{.Config.User}}', container,
        ], timeout=10)
        require(target == container[:12] + ' 1001:65533', 'SSD forward backend user or host differs')
    require(identity == container and privileged is False
            and type(count) is int and count == 0
            and type(restart) is dict and set(restart) == {'Name', 'MaximumRetryCount'}
            and restart['Name'] in ('no', 'unless-stopped')
            and type(restart['MaximumRetryCount']) is int and restart['MaximumRetryCount'] == 0
            and type(state) is dict
            and all(state.get(key) is False for key in ('Paused', 'Restarting', 'Dead')),
            'SSD forward database command or restart state differs')
    started = state.get('StartedAt')
    require(type(started) is str and type(state.get('Pid')) is int
            and type(state.get('ExitCode')) is int and state['ExitCode'] == 0
            and state.get('Error') == '', 'SSD forward database state invalid')
    never_started = re.fullmatch(r'0001-01-01T00:00:00(?:\.0+)?Z', started)
    if state.get('Status') == 'created':
        require(state.get('Running') is False and state['Pid'] == 0 and never_started,
                'SSD forward database is not a never-started candidate')
        if allow_prepared_restart and restart['Name'] == 'unless-stopped':
            return 'created-armed'
        require(restart['Name'] == (capture_restart if capture_restart is not None else 'no'),
                'SSD forward database restart policy differs')
        return 'created'
    require(restart['Name'] == (capture_restart if capture_restart is not None else 'no'),
            'SSD forward database restart policy differs')
    health = state.get('Health', {})
    require(state.get('Status') == 'running' and state.get('Running') is True
            and state['Pid'] > 0 and bool(started) and not never_started
            and type(health) is dict and health.get('Status') in ('starting', 'healthy'),
            'SSD forward database is not an uninterrupted healthy or starting candidate')
    return health['Status']


def site_edge_expected_compose_labels(files,edge,role):
    wanted=','.join(files)
    if edge is None: return (wanted,)
    require(files.count(edge['path'])==1 and files[-1]==edge['path'],'active site edge overlay file ordering differs')
    if role=='ingress': return (wanted,)
    # The first enrollment deliberately recreates only ingress. Other roles
    # may keep their old ordered labels until their next ordinary recreate;
    # they must still pass EXACT new config hash, image and mount verification.
    return wanted,','.join(files[:-1])


def _inspect_recovery_services(config, deps, installed, project, roles,
                               *, upload_receipt=None, prepared_backend=False,
                               forward_database=None, forward_service=None,capture_startup=False):
    # A qualified receipt binds inspection to the effective Compose list.
    # Operational callers currently admit OFF only; ON remains proof-only.
    require(type(prepared_backend) is bool and (not prepared_backend or (
        roles in (('backend',), ['backend']) and type(upload_receipt) is dict
        and upload_receipt.get('mode') == 'on')), 'invalid prepared backend inspection scope')
    require(forward_database is None or (
        forward_database in ("prepare", "reconcile") and
        not prepared_backend and roles in (('db',), ['db'])
        and type(upload_receipt) is dict and upload_receipt.get('mode') == 'on'),
        'invalid forward DB inspection scope')
    require(forward_service is None or (
        forward_service in ('prepare', 'reconcile') and forward_database is None
        and not prepared_backend and type(roles) in (tuple, list) and len(roles) == 1
        and roles[0] in (*SSD_APP_ROLES, 'ingress')
        and type(upload_receipt) is dict and upload_receipt.get('mode') == 'on'),
        'invalid SSD forward service inspection scope')
    require(type(capture_startup) is bool and (not capture_startup or (
            not prepared_backend and forward_database is None and forward_service is None
            and type(roles) in (tuple,list) and len(roles)==1 and roles[0] in ('db',*SSD_APP_ROLES,'ingress')
            and type(upload_receipt) is dict and upload_receipt.get('mode')=='on')),
            'invalid capture startup recovery role')
    if roles is None and upload_receipt is None:
        roles = runtime_roles(config, deps)
    assert_runtime_identity(config, installed)
    runtime = read_runtime_values(config)
    base = compose_command(config, upload_receipt=upload_receipt)
    docker = base[:base.index('compose')]
    compose_index = base.index('compose')
    files = [base[i + 1] for i in range(compose_index + 1, len(base) - 1) if base[i] == '-f']
    external = qualified_external_compose(config, installed)
    active_edge=qualified_active_site_edge(config,deps=deps,verified_lock=installed)
    if capture_startup:
        require(external_binding_has_append(external) and 'HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES' in external['append_writer'].get('environment',{}),
                'capture startup inspection requires the signed capture envelope')


    def readonly(*args):
        return check_output(config, deps, base + list(args))

    rendered = json.loads(readonly('config', '--format', 'json'))

    require(
        type(rendered) is dict
        and rendered.get('name') == project,
        'recovery Compose project mismatch',
    )

    services = rendered.get('services')
    if upload_receipt is not None:
        required_roles = ('db', 'backend', 'frontend', 'ingress')
        require(type(services) is dict,'unsupported upload runtime service topology')
        actual=set(services)
        if _APPEND_ROLE in actual:
            require(external_binding_has_append(external),'unqualified auxiliary writer');actual.remove(_APPEND_ROLE)
        require(actual in (set(required_roles),set(required_roles)|{'preview-worker'}),'unsupported upload runtime service topology')
        available_roles = required_roles + (
            ('preview-worker',) if 'preview-worker' in services else ())
        if roles is None:
            roles = available_roles
        else:
            require(type(roles) in (tuple, list) and bool(roles)
                    and all(type(role) is str and role in available_roles
                            for role in roles)
                    and len(set(roles)) == len(roles),
                    'invalid upload runtime inspection roles')
        compatibility = load_signed_module(config, installed, 'update-compatibility.py')
        comparison = normalize_external_compose(compatibility, rendered, external)
        if upload_receipt['mode'] == 'on':
            raw = read_upload_config_bytes(Path(upload_receipt['override']), 0o600, 16384)
            require(hashlib.sha256(raw).hexdigest() == upload_receipt['override_sha256'],
                    'upload override changed before runtime inspection')
            backend = json.loads(raw, object_pairs_hook=unique_upload_json)['services']['backend']
            check = compatibility.get('without_qualified_upload')
            require(callable(check), 'signed runtime lacks SSD verification')
            check(comparison, backend)
        else:
            check = compatibility.get('require_upload_lifecycle_off')
            require(callable(check), 'signed runtime lacks SSD OFF verification')
            check(comparison)

    require(
        type(services) is dict
        and all(role in services for role in roles),
        'incomplete recovery service contract',
    )

    app_refs = dict(zip(
        ('backend', 'frontend'),
        lock_image_refs(installed),
    ))

    if 'preview-worker' in services:
        app_refs['preview-worker'] = app_refs['backend']
        compatibility = load_signed_module(config, installed, 'update-compatibility.py')
        compatibility['without_preview'](rendered)

    identities = set()
    evidence = {}

    def compose_hash_snapshot():
        hashes = {}
        for line in readonly('config', '--hash', '*').splitlines():
            fields = line.split()
            require(len(fields) == 2 and fields[0] in services and fields[0] not in hashes
                    and re.fullmatch(r'[a-f0-9]{64}', fields[1]), 'invalid recovery Compose hash snapshot')
            hashes[fields[0]] = fields[1]
        require(set(hashes) == set(services), 'incomplete recovery Compose hash snapshot')
        return hashes

    # Compose --hash renders the same complete project for each role. Batch
    # multiple roles in two fresh, independently checked snapshots instead of
    # rendering the complete project twice per role. No persisted cache and
    # no change to single-role forward/recovery validation.
    initial_hashes = compose_hash_snapshot() if upload_receipt is not None and len(roles) > 1 else None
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

        if role == 'preview-worker':
            effective = json.loads(check_output(config, deps, docker + [
                'container', 'inspect', '--format', '{{json .}}',
                readonly('ps', '--all', '-q', role),
            ]))
            compatibility['preview_inspect'](effective, app_refs['backend'])

        if role in app_refs:
            require(
                reference == app_refs[role],
                'recovery application image mismatch: ' + role,
            )

        container = readonly('ps', '--all', '-q', role)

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
                + ('' if prepared_backend or forward_database or forward_service or capture_startup else '{{.State.Health.Status}} ')
                + '{{.State.Restarting}} {{.State.Paused}}',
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
        }
        require(labels.get('com.docker.compose.project.config_files') in
                site_edge_expected_compose_labels(files,active_edge,role),
                'recovery Compose label mismatch: '+role+': com.docker.compose.project.config_files')

        for key, expected in expected_labels.items():
            require(
                labels.get(key) == expected,
                'recovery Compose label mismatch: '
                + role + ': ' + key,
            )

        config_hash = ([role, initial_hashes[role]] if initial_hashes is not None
                       else readonly('config', '--hash', role).split())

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

        if forward_database:
            state = verify_ssd_forward_db_state(config, deps, docker, container,
                                                allow_prepared_restart=forward_database == "prepare")
        elif forward_service:
            state = verify_ssd_forward_service_state(config, deps, docker, container, role,
                                                     allow_prepared_restart=forward_service == 'prepare')
        elif capture_startup:
            state=verify_ssd_forward_service_state(config,deps,docker,container,role,capture_restart=service.get('restart','no'))
        elif prepared_backend:
            require(fields[4] == 'created false false',
                    'prepared SSD backend is not created')
            verify_prepared_ssd_backend_state(config, deps, docker, container)
        else:
            require(fields[4] == 'running healthy false false',
                    'recovery container is not healthy: ' + role)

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

        if active_edge is not None and role=='ingress':
            require(not service.get('ports'),'active private ingress renders public ports')
            for field in ('HostConfig.PortBindings','NetworkSettings.Ports'):
                observed=json.loads(check_output(config,deps,docker+[
                    'container','inspect','--format','{{json .'+field+'}}',container]))
                require(not observed or (field=='NetworkSettings.Ports' and type(observed) is dict
                                         and not any(observed.values())),
                        'active private ingress publishes public ports')
        verify_recovery_mounts(
            config, deps, docker, role,
            container, service, runtime,
        )
        if upload_receipt is not None:
            verify_upload_container_env(
                config, deps, docker, role, container, service,
                **({'prepared_backend': True} if prepared_backend or ((forward_service or capture_startup) and role == 'backend') else {}),
            )
            evidence[role] = {'container_id': container, 'image_id': fields[3],
                              'config_hash': config_hash[1]}
            if forward_database or forward_service or capture_startup:
                evidence[role]['forward_state'] = state

    if upload_receipt is not None:
        # Catch replacement of containers while another role was inspected.
        for role, proof in evidence.items():
            require(readonly('ps', '--all', '-q', role) == proof['container_id'],
                    'upload runtime container changed during inspection: ' + role)
            if initial_hashes is None:
                require(readonly('config', '--hash', role).split() == [role, proof['config_hash']],
                        'upload runtime config changed during inspection: ' + role)
        if initial_hashes is not None:
            require(compose_hash_snapshot() == initial_hashes,
                    'upload runtime config changed during inspection')
        if forward_database:
            after = verify_ssd_forward_db_state(
                config, deps, docker, evidence['db']['container_id'],
                allow_prepared_restart=forward_database == "prepare")
            require(after == state or (state, after) == ('starting', 'healthy'),
                    'SSD DB state changed during inspection')
            evidence['db']['forward_state'] = after
        if forward_service:
            role = roles[0]
            after = verify_ssd_forward_service_state(
                config, deps, docker, evidence[role]['container_id'], role,
                allow_prepared_restart=forward_service == 'prepare')
            require(after == state or (state, after) == ('starting', 'healthy'),
                    'SSD forward service state changed during inspection')
            evidence[role]['forward_state'] = after
        if prepared_backend:
            verify_prepared_ssd_backend_state(
                config, deps, docker, evidence['backend']['container_id'])
    return evidence


def recovery_child_environment(
    config, identity, runtime_sha256, descriptors, *, manual_intent=None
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

    external = qualified_external_compose(config) if manual_intent is None else None
    return {
        **({MANUAL_SSD_INTENT: canonical(manual_intent)} if manual_intent is not None else {}),
        **({EXTERNAL_HANDOFF: external['sha256'],
            EXTERNAL_AUTHORITY_HANDOFF: external_authority_sha256(external)}
           if external is not None else {}),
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

        assert_upload_lifecycle_off()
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


def run_manual_ssd_recovery_admission_probe(environment, descriptors):
    root = Path(environment['HOMECLOUD_RECOVERY_ROOT'])
    outcome = subprocess.run(
        ['/usr/bin/python3', '-B', '-E', '-s', '-S',
         str(root / 'scripts/backup-production.py'), 'probe-manual-ssd-admission'],
        cwd=str(root), env=environment, pass_fds=tuple(descriptors),
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        timeout=120, check=False,
    )
    require(outcome.returncode == 0 and 0 < len(outcome.stdout) <= 4096,
            'ordinary SSD recovery coordinator admission refused')
    try:
        return json.loads(outcome.stdout, object_pairs_hook=unique_upload_json)
    except (ValueError, UnicodeError, RecursionError):
        raise Refusal('invalid ordinary SSD recovery coordinator receipt') from None


def assert_idle_manual_ssd_recovery():
    assert_no_foreign_operation()
    require(not journal_exists() and not os.path.lexists(checkpoint_intent())
            and not os.path.lexists(BASE_DIR / 'inbox' / 'request.json')
            and not os.path.lexists(BASE_DIR / 'status' / 'archiving.json'),
            'ordinary SSD recovery requires an idle signed updater')
    status = BASE_DIR / 'status' / 'current.json'
    if os.path.lexists(status):
        receipt = read_json_root(status, 0o640, GID, 4096)
        require(receipt.get('status') in ('INSTALLED', 'STOP'),
                'unfinished update receipt prevents ordinary SSD recovery')


class ManualSSDRecoveryWindow(NamedTuple):
    identity: dict
    external_profile: bool
    environment: dict
    descriptors: tuple
    verify_readiness: Callable[[], None]
    reference_only_nfs_sources: int = 0
    local_external_sources: Optional[int] = None
    reference_only_nfs_append_sources: int = 0


def nfs_recovery_counts(binding):
    if not external_binding_has_nfs(binding) and not external_binding_has_append(binding):
        return 0, None
    env = binding['backend']['environment']
    try:
        nfs = json.loads(env.get(EXTERNAL_NFS_ENV,'[]'), object_pairs_hook=unique_upload_json)
        local = json.loads(env['HOMECLOUD_EXTERNAL_LIBRARY_SOURCES'],
                           object_pairs_hook=unique_upload_json)
        require(type(nfs) is list and type(local) is list and (0 if external_binding_has_append(binding) else 1) <= len(nfs)
                and len(nfs)+len(local)+(1 if external_binding_has_append(binding) else 0) <= 16, 'invalid NFS recovery source counts')
        keys = [source['key'] for source in nfs + local]
        require(all(type(key) is str and re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}', key)
                    for key in keys) and len(set(keys)) == len(keys),
                'invalid NFS recovery source identities')
        return len(nfs),len(local)
    except (ValueError,TypeError,KeyError,RecursionError) as error:
        raise Refusal('invalid qualified NFS recovery sources') from error


def ordinary_source_receipt_fields(window):
    return {'verified_sources'} | (
        {'reference_only_nfs_sources','nfs_contents_included'}
        if window.reference_only_nfs_sources or window.reference_only_nfs_append_sources else set()) | (
        {'reference_only_nfs_append_sources','nfs_append_contents_included'} if window.reference_only_nfs_append_sources else set())


def ordinary_source_receipt_matches(result, window):
    local = result.get('verified_sources')
    if type(local) is not int or not 0 <= local <= 16:
        return False
    if not window.reference_only_nfs_sources and not window.reference_only_nfs_append_sources:
        return bool(local) == window.external_profile
    return (type(result.get('reference_only_nfs_sources')) is int
            and result['reference_only_nfs_sources'] == window.reference_only_nfs_sources
            and local == window.local_external_sources
            and result.get('nfs_contents_included') is False
            and (not window.reference_only_nfs_append_sources or (type(result.get('reference_only_nfs_append_sources')) is int
                 and result['reference_only_nfs_append_sources']==window.reference_only_nfs_append_sources and result.get('nfs_append_contents_included') is False)))


@contextmanager
def manual_ssd_recovery_window(deps, *, action, generation=None):
    """Bind the intended action under both locks; no maintenance or mutation.

    Only the pre-maintenance stage is supported. A stopped backend or a current
    maintenance inhibitor is not authority for this readiness check.
    """
    require(type(action) is str and action in ('admission', 'backup', 'validate', 'restore'),
            'invalid manual SSD recovery action')
    require((generation is None if action in ('admission', 'backup') else
             type(generation) is str
             and re.fullmatch(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}', generation)),
            'invalid generation for manual SSD recovery action')
    require(os.geteuid() == 0 and sys.platform == 'linux',
            'ordinary SSD recovery requires a root Linux host')
    require(globals().get('__homecloud_ssd_launcher_protocol__') == SSD_LAUNCHER_PROTOCOL,
            'ordinary SSD recovery requires the permanent signed launcher')
    descriptors = acquire_operation_locks()
    try:
        verify_ssd_rollback_locks(descriptors)
        assert_idle_manual_ssd_recovery()
        config = load_config()
        channel = active_channel(config)
        key = load_public_key()
        project, runtime_hash = verify_recovery_runtime(config, key, signed_updates=True)
        deployment, payload = verify_local_deployment(config, deps, key)
        installed, installed_payload = read_installed_lock()
        require(deployment == installed and payload == installed_payload,
                'ordinary SSD recovery requires the exact installed signed generation')
        require_bound_runtime_launcher(config, deployment)
        upload = read_upload_lifecycle_contract(config, deployment)
        require(upload['mode'] == 'on', 'ordinary SSD recovery requires SSD ON')
        external = qualified_external_compose(config, deployment)
        require(external is None or external['ssd'] == upload,
                'external and SSD recovery authorities differ')
        nfs_count, local_count = nfs_recovery_counts(external)
        append_count=1 if external_binding_has_append(external) else 0
        if nfs_count or append_count:
            require_external_checkpoint_helper(
                load_signed_module(config, deployment, 'update-backup.py'), nfs=bool(nfs_count), **({'append':True} if append_count else {}))
        before = qualify_upload_runtime(config, deps, installed, project, expected_receipt=upload)
        compatibility = load_signed_module(config, deployment, 'update-compatibility.py')
        check_applied_history(config, deps, compatibility, installed, upload_receipt=upload)
        identity = {'channel': channel, 'project': project,
                    'deployment_commit': deployment['commit'], 'installed_commit': installed['commit'],
                    'manifest_sha256': installed['manifest_sha256']}
        intent = {'format': 'homecloud-manual-ssd-recovery-v1', 'action': action,
                  'generation': generation, 'channel': channel, 'project': project,
                  'manifest_sha256': installed['manifest_sha256'], 'runtime_sha256': runtime_hash,
                  'upload_contract': upload,
                  'external': {'overlay_sha256': external['sha256'],
                               'authority_sha256': external_authority_sha256(external)}
                              if external is not None else None}
        opened = True

        def verify_readiness():
            require(opened, 'manual SSD recovery window is closed')
            verify_ssd_rollback_locks(descriptors)
            assert_idle_manual_ssd_recovery()
            require(load_config() == config and load_public_key() == key
                    and active_channel(config) == channel
                    and verify_recovery_runtime(config, key, signed_updates=True) == (project, runtime_hash)
                    and verify_local_deployment(config, deps, key) == (deployment, payload)
                    and read_installed_lock() == (installed, installed_payload)
                    and read_upload_lifecycle_contract(config, deployment) == upload
                    and qualified_external_compose(config, deployment) == external
                    and qualify_upload_runtime(config, deps, installed, project, expected_receipt=upload) == before,
                    'ordinary SSD recovery authority changed during admission')
            require_bound_runtime_launcher(config, deployment)
            if action != 'admission':
                check_applied_history(config, deps, compatibility, installed, upload_receipt=upload)

        with recovery_handoff_descriptors(descriptors) as inherited:
            environment = recovery_child_environment(
                config, identity, runtime_hash, inherited, manual_intent=intent,
            )
            if append_count and action in ('backup','restore'):
                active=append_ledger_read(append_ledger_directory(),'active.json')
                require(active is not None and active==inspect_qualified_append_writer(config,deps,installed,project,external)['receipt'],'NFS append generation unavailable before recovery')
                environment[_APPEND_HANDOFF]=canonical(active)
            try:
                yield ManualSSDRecoveryWindow(
                    identity, external is not None, environment, inherited, verify_readiness,
                    nfs_count, local_count, append_count,
                )
            finally:
                opened = False
    finally:
        release_operation_locks(descriptors)


def manual_ssd_recovery_admission(deps):
    """Only a signed read-only probe; no drain, maintenance or archive writes."""
    with manual_ssd_recovery_window(deps, action='admission') as window:
        observed = run_manual_ssd_recovery_admission_probe(window.environment, window.descriptors)
        expected = {'format': 'homecloud-manual-ssd-admission-v1',
                    'channel': window.identity['channel'],
                    'manifest_sha256': window.identity['manifest_sha256'],
                    'external_profile': window.external_profile}
        require(type(observed) is dict and type(observed.get('external_profile')) is bool
                and observed == expected, 'ordinary SSD recovery coordinator identity mismatch')
        window.verify_readiness()
        return {**window.identity, 'ssd_mode': 'on', 'external_profile': window.external_profile}



def run_ordinary_archive_inspection_probe(environment, descriptors, generation, *, validate_sql=False):
    root = Path(environment['HOMECLOUD_RECOVERY_ROOT'])
    outcome = subprocess.run(
        ['/usr/bin/python3', '-B', '-E', '-s', '-S',
         str(root / 'scripts/backup-production.py'),
         'validate-ordinary-archive' if validate_sql else 'inspect-ordinary-archive', generation],
        cwd=str(root), env=environment, pass_fds=tuple(descriptors),
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        timeout=24 * 3600, check=False,
    )
    require(outcome.returncode == 0 and 0 < len(outcome.stdout) <= 4096,
            'ordinary encrypted archive inspection refused')
    try:
        return json.loads(outcome.stdout,object_pairs_hook=unique_upload_json)
    except (ValueError, UnicodeError, RecursionError):
        raise Refusal('invalid ordinary archive inspection receipt') from None


def qualify_ordinary_archive(deps, generation, *, validate_sql):
    """Verify ciphertexts, or also replay SQL on a disposable DB; never restore."""
    with manual_ssd_recovery_window(deps,action='validate',generation=generation) as window:
        window.verify_readiness()
        result = run_ordinary_archive_inspection_probe(
            window.environment,window.descriptors,generation,
            **({'validate_sql':True} if validate_sql else {}),
        )
        expected = {
            'format':('homecloud-ordinary-archive-validation-v1' if validate_sql
                      else 'homecloud-ordinary-archive-inspection-v1'),
            'channel':window.identity['channel'],
            'manifest_sha256':window.identity['manifest_sha256'],
            'generation':generation,
            'application_members':4,'sql_validated':validate_sql,
        }
        require(type(result) is dict and set(result) == set(expected) | ordinary_source_receipt_fields(window)
                and type(result.get('application_members')) is int
                and all(result.get(key) == value for key,value in expected.items())
                and result.get('sql_validated') is validate_sql
                and ordinary_source_receipt_matches(result, window),
                'ordinary archive inspection identity mismatch')
        window.verify_readiness()
        return result


def ordinary_archive_inspection(deps,generation):
    return qualify_ordinary_archive(deps,generation,validate_sql=False)


def ordinary_archive_validation(deps,generation):
    return qualify_ordinary_archive(deps,generation,validate_sql=True)




def run_ordinary_backup_producer(window, deps):
    return run_ordinary_writer_producer(window,deps,action='backup',generation=None)


def run_ordinary_writer_producer(window,deps,*,action,generation):
    """Run the exact signed ordinary coordinator under the original PG drain."""
    config = load_config()
    key = load_public_key()
    installed, signed_payload = read_installed_lock()
    identity = window.identity
    stored = json.loads(window.environment[MANUAL_SSD_INTENT],object_pairs_hook=unique_upload_json)
    require((action == 'backup' and generation is None or action == 'restore'
             and type(generation) is str and re.fullmatch(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}',generation))
            and (stored.get('action'),stored.get('generation')) == (action,generation),
            'ordinary writer producer requires its typed worker receipt')
    upload = stored['upload_contract']
    external = qualified_external_compose(config,installed)
    project = identity['project']
    before = qualify_upload_runtime(config,deps,installed,project,expected_receipt=upload)
    service_ids = {role:view['container_id'] for role,view in before['containers'].items()
                   if role != 'db'}
    require({'backend','frontend','ingress'}.issubset(service_ids)
            and all(type(value) is str and HASH.fullmatch(value) for value in service_ids.values()),
            'ordinary writer service identities unavailable')
    transport = load_signed_module(config,installed,'update-backup.py')
    require(transport.get('SSD_DRAIN_HANDOFF_PROTOCOL') == SSD_DRAIN_HANDOFF_PROTOCOL
            and callable(transport.get('open_ssd_drain_channel'))
            and callable(transport.get('run_helper_process')),
            'signed ordinary writer transport unavailable')
    factory, confirm_runtime = bind_ssd_drain_session(config,deps,installed,project,upload, **({'management_restore':True} if action=='restore' and 'ExternalLibraryManagement1792834000000' in installed.get('schema_migrations',[]) else {}))
    marker = CONFIG_PATH.parent/'maintenance'/'maintenance.inhibit'
    captured_marker = None

    def prove_owned(phase):
        nonlocal captured_marker
        if phase == 'before-intent':
            window.verify_readiness()
            require(not os.path.lexists(marker),'ordinary writer requires an unowned maintenance area')
            return
        verify_ssd_rollback_locks(window.descriptors)
        require(not journal_exists() and not os.path.lexists(checkpoint_intent())
                and verify_recovery_runtime(config,key,signed_updates=True) == (project,stored['runtime_sha256'])
                and verify_local_deployment(config,deps,key) == (installed,signed_payload)
                and read_installed_lock() == (installed,signed_payload)
                and read_upload_lifecycle_contract(config,installed) == upload
                and qualified_external_compose(config,installed) == external,
                'ordinary writer signed authority changed under maintenance')
        payload = read_deployment_file(marker,0o600)
        info = marker.lstat()
        owned = (info.st_dev,info.st_ino)
        require(payload == b'homecloud-maintenance-v1\n' and info.st_gid == ROOT_GID,
                'ordinary writer maintenance descriptor is invalid')
        if phase == 'owned-pre-stop':
            require(captured_marker is None,'ordinary writer cannot claim another operation marker')
            captured_marker = owned
            return
        require(phase in ('owned-stopped','owned-before-restart') and captured_marker == owned,
                'ordinary writer lost its maintenance marker')
        if phase=='owned-before-restart':return
        for role, container in service_ids.items():
            current = check_output(config,deps,compose_command(
                config,'ps','--all','-q',role,upload_receipt=upload))
            require(current == container,'ordinary stopped writer identity changed')
            state = json.loads(check_output(config,deps,docker_prefix(config)+[
                'inspect','--format','{{json .State}}',container,
            ]),object_pairs_hook=unique_upload_json)
            require(type(state) is dict and state.get('Status') in ('created','exited')
                    and state.get('Running') is False and state.get('Restarting') is False
                    and state.get('Paused') is False,'ordinary service writer is still active')
        database = qualify_upload_runtime(config,deps,installed,project,roles=('db',),expected_receipt=upload)
        require(database['containers']['db'] == before['containers']['db'],
                'ordinary writer database identity changed')

    root = Path(window.environment['HOMECLOUD_RECOVERY_ROOT'])
    arguments = (['backup-ordinary-application'] if action == 'backup'
                 else ['restore-ordinary-application',generation])
    append=external_binding_has_append(external)
    options={}
    if append:
        active=validate_append_generation_receipt(json.loads(window.environment[_APPEND_HANDOFF],object_pairs_hook=unique_upload_json))
        def retire_writer(confirm_idle):
            require(append_ledger_read(append_ledger_directory(),'active.json')==active,'ordinary writer generation changed before stop')
            retire_qualified_append_generation(config,deps,installed,project,external,confirm_idle)
        def restart_writer():
            require(append_ledger_read(append_ledger_directory(),'retired-'+active['generationId']+'.json')==dict(active,phase='retired'),'ordinary writer retirement missing')
            # Exact current signed DB, not pre-restore identity. Child has proved
            # PDO restore and holds marker; query zero unresolved again here.
            database=qualify_upload_runtime(config,deps,installed,project,roles=('db',),expected_receipt=upload)['containers']['db']['container_id']
            result=check_output(config,deps,docker_prefix(config)+['exec',database,'/bin/sh','-ec',
                'test -n "$POSTGRES_USER"; exec env -i PATH=/usr/local/bin:/usr/bin:/bin PGCONNECT_TIMEOUT=3 psql -X -Atqw -v ON_ERROR_STOP=1 -h /var/run/postgresql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"',
                'nfs-append-check',"SELECT NOT EXISTS(SELECT 1 FROM public.nfs_append_operations WHERE phase IS NULL OR phase NOT IN ('done','cancelled'))"],timeout=10)
            require(result=='t','NFS append pending operations after restore or backup')
            start_registered_append_writer(config,deps,installed,project,external)
        options={'retire_append':retire_writer,'restart_append':restart_writer}
    with ordinary_ssd_writer_drain(factory,confirm_runtime,prove_owned,action=action,generation=generation,**options) as handoff:
        with transport['open_ssd_drain_channel'](handoff) as channel:
            parent, child, notify = channel
            environment = {**window.environment,'HOMECLOUD_ORDINARY_DRAIN_FD':str(child.fileno())}
            outcome = transport['run_helper_process'](
                ['/usr/bin/python3','-B','-E','-s','-S',
                 str(root/'scripts/backup-production.py'),*arguments],
                cwd=str(root),env=environment,pass_fds=(*window.descriptors,child.fileno()),
                stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                timeout=24*3600,drain_channel=(parent,child,notify),drain_prepare_timeout=24*3600,
                **({'append_recovery':True} if append else {}),
            )
    require(outcome.returncode == 0 and 1 <= len(outcome.stdout) <= 4096,
            'ordinary writer operation did not complete; inspect retained maintenance')
    try:
        return json.loads(outcome.stdout,object_pairs_hook=unique_upload_json)
    except (ValueError,UnicodeError,RecursionError):
        raise Refusal('invalid ordinary application writer receipt') from None


def ordinary_application_backup(deps, generation=None):
    require(generation is None,'ordinary application backup does not take a selected generation')
    with manual_ssd_recovery_window(deps,action='backup') as window:
        window.verify_readiness()
        result = run_ordinary_backup_producer(window,deps)
        expected = {'format':'homecloud-ordinary-archive-backup-v1','channel':window.identity['channel'],
                    'manifest_sha256':window.identity['manifest_sha256'],'offsite_verified':True}
        require(type(result) is dict and set(result) == set(expected) | ordinary_source_receipt_fields(window) | {
                    'generation','source_cut_verified',
                }
                and all(result.get(key) == value for key,value in expected.items())
                and result.get('offsite_verified') is True and result['source_cut_verified'] is True
                and type(result['generation']) is str
                and re.fullmatch(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}',result['generation'])
                and ordinary_source_receipt_matches(result, window),
                'ordinary application backup receipt identity differs')
        window.verify_readiness()
        return result


def ordinary_application_restore(deps,generation):
    require(type(generation) is str and re.fullmatch(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}',generation),
            'ordinary restore requires selecting one verified generation')
    with manual_ssd_recovery_window(deps,action='restore',generation=generation) as window:
        window.verify_readiness()
        result = run_ordinary_writer_producer(window,deps,action='restore',generation=generation)
        expected = {'format':'homecloud-ordinary-archive-restore-v1','channel':window.identity['channel'],
                    'manifest_sha256':window.identity['manifest_sha256'],'generation':generation,
                    'restored':True,'guest_registry_rewritten':False,
                    'external_reindex_required':window.external_profile}
        require(type(result) is dict and set(result) == set(expected) | ordinary_source_receipt_fields(window)
                and all(result.get(key) == value for key,value in expected.items())
                and result['restored'] is True and result['guest_registry_rewritten'] is False
                and result['external_reindex_required'] is window.external_profile
                and ordinary_source_receipt_matches(result, window),
                'ordinary application restore receipt identity differs')
        window.verify_readiness()
        return result


def run_ordinary_source_export_probe(environment, descriptors, source_key):
    root = Path(environment['HOMECLOUD_RECOVERY_ROOT'])
    outcome = subprocess.run(
        ['/usr/bin/python3','-B','-E','-s','-S',
         str(root/'scripts/backup-production.py'),'export-ordinary-source',source_key],
        cwd=str(root),env=environment,pass_fds=tuple(descriptors),
        stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
        timeout=24*3600,check=False,
    )
    require(outcome.returncode == 0 and 1 <= len(outcome.stdout) <= 4096,
            'ordinary encrypted source export refused')
    try:
        return json.loads(outcome.stdout,object_pairs_hook=unique_upload_json)
    except (ValueError,UnicodeError,RecursionError):
        raise Refusal('invalid ordinary source export receipt') from None


def ordinary_source_export(deps, source_key):
    """Encrypt approved snapshot bytes separately, never create an app backup."""
    require(type(source_key) is str and re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}',source_key),
            'ordinary source export requires an explicit library key')
    with manual_ssd_recovery_window(deps,action='backup') as window:
        require(window.external_profile,'ordinary source export requires an enrolled source')
        window.verify_readiness()
        result = run_ordinary_source_export_probe(window.environment,window.descriptors,source_key)
        expected = {'format':'homecloud-ordinary-source-export-v1','channel':window.identity['channel'],
                    'manifest_sha256':window.identity['manifest_sha256'],
                    'source_key':source_key,'offsite_verified':True}
        require(type(result) is dict and set(result) == set(expected) | {'generation'}
                and all(result.get(key) == value for key,value in expected.items())
                and result.get('offsite_verified') is True
                and type(result['generation']) is str
                and re.fullmatch(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}',result['generation']),
                'ordinary source export receipt identity mismatch')
        window.verify_readiness()
        return result


def recovery_admission(deps):
    """Read-only preflight; does not authorize a later operation."""
    if signed_ssd_lifecycle_channel() is not None:
        return manual_ssd_recovery_admission(deps)
    with recovery_operation_window(deps) as admitted:
        identity, _, _ = admitted
        return identity




def approve_share_policy_migration(deps, choice):
    require(os.geteuid() == 0, 'requires root')
    require(choice in ('preserve', 'all'),
            'invalid share policy migration choice')

    assert_upload_lifecycle_off()
    config = load_config()
    descriptors = acquire_operation_locks()

    try:
        assert_no_foreign_operation()
        require(
            not journal_exists()
            and not checkpoint_intent().exists()
            and not (BASE_DIR / 'inbox' / 'request.json').exists(),
            'another update is awaiting reconciliation',
        )

        receipt = BASE_DIR / 'status' / 'current.json'
        if receipt.exists():
            status = read_json_root(receipt, 0o640, GID, 4096)
            require(
                status.get('status') in ('INSTALLED', 'STOP'),
                'update requires reconciliation',
            )

        key = load_public_key()
        installed, _ = read_installed_lock()
        deployment, _ = verify_local_deployment(config, deps, key)
        check_deployment_compatibility(deployment, installed)

        project, _ = verify_recovery_runtime(
            config, key, signed_updates=True,
        )
        verify_recovery_services(config, deps, installed, project)

        compatibility = load_signed_module(
            config, deployment, 'update-compatibility.py',
        )
        check_applied_history(config, deps, compatibility, installed)

        catalog = load_release_catalog(config, deps, key, deployment)
        entry = highest_release(catalog, installed)
        require(entry is not None, 'no signed update candidate')

        candidate, _, _, staged, _, _ = stage_release(
            config, deps, key, deployment, installed, entry,
            discovery=True,
        )

        require(
            staged.get('share_policy_discovery_only') is True,
            'candidate does not require legacy policy migration',
        )

        validator = load_signed_module(
            staged, candidate, 'recovery_config.py', 'scripts',
        )

        validator['plan_legacy_share_policy'](
            staged['share_policy_source'], choice,
        )

        raw = read_deployment_file(env_path(config), 0o600)
        digest = hashlib.sha256(raw).hexdigest()

        require(
            digest == staged['share_policy_source_sha256'],
            'runtime changed during migration approval',
        )

        approval = {
            'format': 'homecloud-share-policy-migration-v1',
            'previous': installed['manifest_sha256'],
            'candidate': candidate['manifest_sha256'],
            'runtime_sha256': digest,
            'choice': choice,
        }

        write_private_file(
            CONFIG_PATH.parent / 'share-policy-migration.json',
            canonical(approval).encode(),
            0o600,
            ROOT_GID,
        )

        print('SHARE_POLICY_MIGRATION_APPROVED '
              + candidate['manifest_sha256'] + ' ' + choice)

    finally:
        release_operation_locks(descriptors)


REPLACEMENT_PENDING = 'replacement.pending.json'
REPLACEMENT_FORMAT = 'homecloud-replacement-request-v1'
REPLACEMENT_STAGE_BASE = Path('/mnt/homecloud-replacement')
REPLACEMENT_FINAL_BASE = Path('/mnt/homecloud-external')
REPLACEMENT_GENERATION = re.compile(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}')
REPLACEMENT_SOURCE_KEY = re.compile(r'[a-z0-9][a-z0-9-]{0,62}')
REPLACEMENT_PHASES = (
    'ARMED', 'FENCED', 'COPYING', 'VERIFIED_BYTES', 'MOVING', 'VERIFIED_MOUNT',
    'PUBLISHING', 'VERIFIED_PROFILE', 'QUARANTINING', 'QUARANTINED',
    'PREPARING_START', 'START_READY', 'ACTIVATION_AUTHORIZED', 'ACTIVE', 'COMPLETE',
)

class ReplacementStopped(Exception):
    def __init__(self, stage):
        require(stage in ('ADMISSION', *REPLACEMENT_PHASES), 'invalid replacement stop phase')
        self.stage = stage
        super().__init__('replacement operation stopped')



def replacement_bytes(record):
    return (canonical(record) + '\n').encode('ascii')


def replacement_sha(raw):
    return hashlib.sha256(raw).hexdigest()


def parse_replacement_request(raw, *, channel, project, manifest_sha256, runtime_sha256, generation, source_key):
    """The root operator selects a generation independently of encrypted input."""
    hashes = {'manifest_sha256', 'runtime_sha256', 'old_profile_sha256', 'old_overlay_sha256',
              'desired_profile_sha256', 'source_receipt_sha256'}
    require(type(raw) is bytes and 0 < len(raw) <= 8192, 'invalid replacement request size')
    try:
        record = json.loads(raw.decode('ascii'), object_pairs_hook=unique_upload_json)
    except (ValueError, UnicodeError, RecursionError):
        raise Refusal('invalid replacement request encoding') from None
    require(type(record) is dict and set(record) == hashes | {
                'format', 'attempt', 'channel', 'project', 'generation', 'source_key'}
            and record['format'] == REPLACEMENT_FORMAT and replacement_bytes(record) == raw
            and all(type(record[name]) is str and HASH.fullmatch(record[name]) for name in hashes)
            and type(record['attempt']) is str and re.fullmatch(r'[a-f0-9]{32}', record['attempt'])
            and channel in ('test', 'release') and type(project) is str
            and re.fullmatch(r'[a-z][a-z0-9-]{1,30}', project)
            and project not in ('homecloud-preview', 'homecloud', 'docker', 'test')
            and type(generation) is str and REPLACEMENT_GENERATION.fullmatch(generation)
            and type(source_key) is str and REPLACEMENT_SOURCE_KEY.fullmatch(source_key)
            and (record['channel'], record['project'], record['manifest_sha256'],
                 record['runtime_sha256'], record['generation'], record['source_key'])
                == (channel, project, manifest_sha256, runtime_sha256, generation, source_key)
            and record['old_profile_sha256'] != record['desired_profile_sha256'],
            'replacement request differs from the selected signed installation/source')
    return record


def verify_replacement_fstab(raw, source_key, uuid, kind):
    """Require one independently configured persistent mount, not a second bind."""
    require(type(raw) is bytes and 0 < len(raw) <= 65536
            and type(source_key) is str and REPLACEMENT_SOURCE_KEY.fullmatch(source_key)
            and type(uuid) is str and re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', uuid)
            and kind in ('ext4', 'xfs'), 'invalid persistent replacement mount request')
    try:
        lines = raw.decode('utf-8').splitlines()
    except UnicodeError:
        raise Refusal('invalid persistent replacement mount table') from None
    final = str(REPLACEMENT_FINAL_BASE / source_key)
    expected = 'UUID=' + uuid
    found = 0
    for line in lines:
        fields = line.partition('#')[0].split()
        if not fields:
            continue
        require(4 <= len(fields) <= 6, 'invalid host mount table entry')
        device, target, filesystem, options = fields[:4]
        if target.rstrip('/') != final and uuid.casefold() not in device.casefold():
            continue
        requested = options.split(',')
        require((device, target, filesystem) == (expected, final, kind)
                and len(set(requested)) == len(requested) and bool(requested)
                and set(requested) <= {'defaults', 'rw', 'auto', 'nofail', 'nosuid', 'nodev', 'noexec',
                                       'noatime', 'relatime', 'discard'}
                and not (set(requested) >= {'noatime', 'relatime'})
                and len(fields) == 6 and fields[4] in ('0', '1') and fields[5] in ('0', '1', '2'),
                'replacement persistence must use the exact writable full filesystem')
        found += 1
    require(found == 1, 'exactly one persistent replacement mount is required')


def advance_replacement_cutover(store, actions):
    """Monotonic write-ahead protocol. Each effect must re-observe on retry.

    Independent authority is checked both on entry and at each side-effect
    point by the native adapter. The journal never admits a writer by itself.
    """
    while True:
        phase, proofs = store.read()
        require(phase in REPLACEMENT_PHASES, 'unknown durable replacement phase')
        actions.verify(phase, proofs)
        if phase == 'COMPLETE':
            return phase
        target = REPLACEMENT_PHASES[REPLACEMENT_PHASES.index(phase) + 1]
        receipt = actions.transition(phase, target, proofs)
        require(type(receipt) is dict and 0 < len(replacement_bytes(receipt)) <= 4096,
                'replacement effect lacks bounded evidence')
        store.advance(phase, target, receipt)


def replacement_publish_exclusive(path, raw, *, operation=None):
    """Atomic no-clobber publication with no incomplete named file on crash."""
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    require(hasattr(os, 'O_TMPFILE') and hasattr(libc, 'linkat')
            and type(raw) is bytes and 0 < len(raw) <= 65536,
            'replacement durable exclusive publication unavailable')
    parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        require(os.path.samestat(os.fstat(parent), path.parent.lstat()),
                'replacement durable publication directory changed')
        fd = os.open('.', os.O_TMPFILE | os.O_RDWR | os.O_CLOEXEC, 0o600, dir_fd=parent)
        try:
            os.fchown(fd, ROOT_UID, ROOT_GID)
            os.fchmod(fd, 0o600)
            if operation is not None:
                require(type(operation) is str and HASH.fullmatch(operation), 'invalid replacement marker owner')
                os.setxattr(fd, 'user.homecloud.replacement-operation', operation.encode('ascii'))
            view = memoryview(raw)
            while view:
                length = os.write(fd, view)
                require(length > 0, 'replacement durable publication could not finish')
                view = view[length:]
            os.fsync(fd)
            if libc.linkat(-100, os.fsencode(f'/proc/self/fd/{fd}'), parent, os.fsencode(path.name), 0x400) != 0:
                raise Refusal('replacement durable destination is occupied or unavailable')
            os.fsync(parent)
            info = os.fstat(fd)
            require(info.st_nlink == 1 and os.path.samestat(info, path.lstat())
                    and os.path.samestat(os.fstat(parent), path.parent.lstat())
                    and os.pread(fd, len(raw) + 1, 0) == raw, 'replacement durable publication proof differs')
        finally:
            os.close(fd)
    finally:
        os.close(parent)


def replacement_private_dir(path, mode=0o700):
    verify_deployment_parents(path)
    require(path.is_absolute() and path.resolve(strict=True) == path,
            'replacement directory is not canonical')
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode)
            and (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (ROOT_UID, ROOT_GID, mode),
            'replacement directory is not private')
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        require(os.path.samestat(info, os.fstat(fd))
                and not {'system.posix_acl_access', 'system.posix_acl_default'}.intersection(os.listxattr(fd)),
                'replacement directory identity differs')
    finally:
        os.close(fd)
    return info.st_dev, info.st_ino


class ReplacementJournal:
    """One exact pending scope, append-only logical history, no stale replay."""
    def __init__(self, path, archive, request, prove):
        self.path, self.archive, self.request, self.prove = path, archive, request, prove
        self.anchor = (replacement_private_dir(path.parent, 0o711), replacement_private_dir(archive.parent))

    def guard(self):
        self.prove()
        require(self.anchor == (replacement_private_dir(self.path.parent, 0o711),
                                replacement_private_dir(self.archive.parent)),
                'replacement journal directory changed')

    def load(self, path=None):
        self.guard()
        target = self.path if path is None else path
        require(target in (self.path, self.archive), 'unexpected replacement journal path')
        if not os.path.lexists(target):
            return None
        raw = read_upload_config_bytes(target, 0o600, 65536)
        try:
            value = json.loads(raw.decode('ascii'), object_pairs_hook=unique_upload_json)
        except (ValueError, UnicodeError, RecursionError):
            raise Refusal('invalid replacement journal') from None
        require(type(value) is dict and set(value) == {'format', 'request_sha256', 'binding', 'history', 'mount_epochs'}
                and value['format'] == 'homecloud-replacement-operation-v1'
                and value['request_sha256'] == self.request
                and type(value['binding']) is dict and type(value['history']) is list
                and 0 < len(value['history']) <= len(REPLACEMENT_PHASES)
                and raw == replacement_bytes(value), 'replacement journal belongs to another operation')
        for index, item in enumerate(value['history']):
            require(type(item) is dict and set(item) == {'phase', 'proof'}
                    and item['phase'] == REPLACEMENT_PHASES[index] and type(item['proof']) is dict
                    and 0 < len(replacement_bytes(item['proof'])) <= 4096,
                    'invalid replacement journal phase sequence')
        epochs = value['mount_epochs']
        require(type(epochs) is list and 1 <= len(epochs) <= 6
                and epochs[0] == {'boot_id': value['binding']['boot_id'], 'descriptor': value['binding']['target']},
                'replacement mount epoch history lacks its original scope')
        seen = set()
        for epoch in epochs:
            require(type(epoch) is dict and set(epoch) == {'boot_id', 'descriptor'}
                    and type(epoch['boot_id']) is str
                    and re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', epoch['boot_id'])
                    and epoch['boot_id'] not in seen and type(epoch['descriptor']) is dict
                    and set(epoch['descriptor']) == {'device', 'inode', 'mount_id'}
                    and all(type(epoch['descriptor'][key]) is str and
                            epoch['descriptor'][key] == value['binding']['target'][key] for key in ('device', 'inode'))
                    and type(epoch['descriptor']['mount_id']) is int and epoch['descriptor']['mount_id'] > 0,
                    'replacement mount epoch differs from the original persistent extent')
            seen.add(epoch['boot_id'])
        self.guard()
        return value

    def initialize(self, binding):
        require(self.load() is None and self.load(self.archive) is None,
                'replacement attempt has durable evidence already')
        raw = replacement_bytes({'format': 'homecloud-replacement-operation-v1',
                                 'request_sha256': self.request, 'binding': binding,
                                 'history': [{'phase': 'ARMED', 'proof': {}}],
                                 'mount_epochs': [{'boot_id': binding['boot_id'], 'descriptor': binding['target']}]})
        require(len(raw) <= 8192, 'replacement initial journal exceeds budget')
        self.guard()
        replacement_publish_exclusive(self.path, raw)
        require(replacement_bytes(self.load()) == raw, 'replacement command not durably armed')

    def read(self):
        latest = self.load()
        require(latest is not None, 'replacement pending journal disappeared')
        history = {event['phase']: event['proof'] for event in latest['history']}
        return latest['history'][-1]['phase'], history

    def advance(self, current, expected, proof):
        prior = self.load()
        require(prior is not None and prior['history'][-1]['phase'] == current
                and REPLACEMENT_PHASES[len(prior['history'])] == expected,
                'replacement journal compare-and-advance refused')
        raw_prior = replacement_bytes(prior)
        prior['history'].append({'phase': expected, 'proof': proof})
        raw = replacement_bytes(prior)
        self.guard()
        require(len(raw) <= 65536 and read_upload_config_bytes(self.path, 0o600, 65536) == raw_prior,
                'replacement journal changed before publication')
        write_private_file(self.path, raw, gid=ROOT_GID)
        require(replacement_bytes(self.load()) == raw, 'replacement phase was not durable')

    def record_mount_epoch(self, phase, previous, observed):
        """A new authenticated boot observation may replace only the volatile mount ID."""
        original = self.load()
        require(original is not None and original['history'][-1]['phase'] == phase
                and original['mount_epochs'][-1] == previous
                and observed['boot_id'] not in {item['boot_id'] for item in original['mount_epochs']}
                and observed['descriptor']['device'] == previous['descriptor']['device']
                and observed['descriptor']['inode'] == previous['descriptor']['inode']
                and len(original['mount_epochs']) < 6,
                'replacement boot resume does not preserve exact persistent extent')
        raw = replacement_bytes(original)
        original['mount_epochs'].append(observed)
        self.guard()
        require(read_upload_config_bytes(self.path, 0o600, 65536) == raw,
                'replacement journal changed before new mount epoch')
        write_private_file(self.path, replacement_bytes(original), gid=ROOT_GID)
        require(self.load() == original, 'replacement boot observation was not durable')


    def complete(self):
        latest = self.load()
        require(latest is not None and latest['history'][-1]['phase'] == 'COMPLETE',
                'cannot archive incomplete replacement')
        prior = self.load(self.archive)
        if prior is None:
            replacement_publish_exclusive(self.archive, replacement_bytes(latest))
        require(self.load(self.archive) == latest and self.load() == latest,
                'replacement archive differs from complete transition')
        self.path.unlink()
        fsync_dir(self.path.parent)
        self.guard()


@contextmanager
def signed_replacement_modules(config, lock):
    """Import only exact already verified colocated recovery bytes, in-process."""
    import types
    files = ('recovery_config', 'recovery_storage', 'restore_storage', 'backup-production', 'reconcile')
    sources = {}
    for name in files:
        relative = 'scripts/' + name + '.py'
        path = Path(config['compose_project_dir']) / relative
        raw = read_deployment_file(path, 0o644)
        require(replacement_sha(raw) == lock['source_files'].get(relative),
                'replacement recovery module differs from signed deployment')
        sources[name] = (path, raw)
    names = {name.replace('-', '_') for name in files}
    require(not names.intersection(sys.modules), 'ambient recovery module is already loaded')
    base = dict(os.environ)
    try:
        # Age and storage helpers use subprocesses. No operator PYTHONPATH,
        # Docker context, environment-based command or alternate credentials.
        os.environ.clear()
        os.environ.update({**compose_env(config), 'LC_ALL': 'C', 'TZ': 'UTC'})
        for name, (path, raw) in sources.items():
            module = types.ModuleType(name.replace('-', '_'))
            module.__file__ = str(path)
            sys.modules[module.__name__] = module
            exec(compile(raw, str(path), 'exec'), module.__dict__)
        yield {name: sys.modules[name] for name in names}
    finally:
        for name in names:
            sys.modules.pop(name, None)
        os.environ.clear()
        os.environ.update(base)


def replacement_old_binding(directory, approved, payload, upload):
    """Parse historical configuration as provenance, not live write authority."""
    try:
        data = json.loads(payload.decode('ascii'), object_pairs_hook=unique_upload_json)
    except (ValueError, UnicodeError, RecursionError):
        raise Refusal('invalid retained replacement overlay') from None
    require(type(data) is dict and set(data) == {'services'} and type(data['services']) is dict
            and set(data['services']) == {'backend'} and type(data['services']['backend']) is dict
            and replacement_bytes(data) == payload and replacement_sha(payload) == approved['old_overlay_sha256'],
            'retained replacement overlay differs from approved history')
    authority = {'profile_sha256': approved['old_profile_sha256'], 'overlay_sha256': approved['old_overlay_sha256']}
    return {'path': str(directory / EXTERNAL_OVERLAY_NAME), 'sha256': approved['old_overlay_sha256'],
            'authority_sha256': replacement_sha(canonical(authority).encode('ascii')),
            'backend': data['services']['backend'], 'payload': payload, 'ssd': upload}


def replacement_pending_proof(config, deps, lock, upload, database):
    """Check stock pending SQL against the exact, independently inspected live database."""
    require(type(database) is str and HASH.fullmatch(database), 'invalid replacement database identity')
    root = Path(config['compose_project_dir'])
    path = root / 'scripts/recovery-pending.sql'
    raw = read_deployment_file(path, 0o644)
    require(replacement_sha(raw) == lock['source_files'].get('scripts/recovery-pending.sql'),
            'replacement pending SQL guard is not signed')
    helper = load_signed_module(config, lock, 'update-db-checkpoint.py')
    guard = helper.get('_ORDINARY_EXTERNAL_GUARD')
    require(type(guard) is bytes and 0 < len(guard) <= 8192, 'replacement external SQL guard unavailable')
    replacement_sql(config, deps, database, b'BEGIN READ ONLY;\n' + upload + raw + b'\n' + guard + b'\nCOMMIT;\n')


def replacement_docker_prefix(config):
    # The stock docker_prefix() calls ordinary Compose qualification, which
    # requires the dead library. No general Compose fallback is introduced.
    require(config.get('docker_config') == str(CONFIG_PATH.parent / 'docker'),
            'replacement requires the fixed signed local Docker config')
    return ['docker', '--config', config['docker_config'], '--host', 'unix:///var/run/docker.sock']


def replacement_applied_history(config, deps, compatibility, lock, upload, database):
    require(type(database) is str and HASH.fullmatch(database)
            and read_upload_lifecycle_contract(config, lock) == upload,
            'replacement exact migration history authority differs')
    sql = b'SELECT "timestamp", name FROM public.migrations ORDER BY id;\n'
    outcome = deps.run(replacement_psql(config, database), input=sql, env=compose_env(config), timeout=30)
    raw = outcome.stdout or b''
    require(outcome.returncode == 0 and type(raw) is bytes and 0 < len(raw) <= 65536,
            'replacement migration history unavailable')
    compatibility['check_applied_migrations'](lock, [line.split('|') for line in raw.decode('ascii').splitlines()])
    require(read_upload_lifecycle_contract(config, lock) == upload, 'replacement migration authority changed')


def replacement_psql(config, database):
    return replacement_docker_prefix(config) + [
        'exec', '-i', database, '/bin/sh', '-ec',
        'test -n "$POSTGRES_USER"; '
        'case "$POSTGRES_DB" in ""|*=*|*/*) exit 1;; esac; '
        'exec env -i PATH=/usr/local/bin:/usr/bin:/bin PGCONNECT_TIMEOUT=3 '
        'psql -X -Atqw -v ON_ERROR_STOP=1 -h /var/run/postgresql '
        '-U "$POSTGRES_USER" -d "$POSTGRES_DB"',
    ]


def replacement_sql(config, deps, database, sql):
    require(type(database) is str and HASH.fullmatch(database) and type(sql) is bytes
            and 0 < len(sql) <= 65536, 'invalid fixed replacement SQL request')
    result = deps.run(replacement_psql(config, database), input=sql, env=compose_env(config), timeout=120)
    require(result.returncode == 0, 'replacement database guard refused')


def replacement_runtime_inventory(config, deps, lock, project, upload, old, historical_overlay,
                                  *, qualified_new=None, backend_transition=False, stopped=False):
    """Fixed local daemon, exact project labels/images/binds, no old mount approval.

    The retained overlay is accepted only for read-only inspection. Neither
    Compose start nor write admission can consume the historical config.
    """
    assert_runtime_identity(config, lock)
    compatibility = load_signed_module(config, lock, 'update-compatibility.py')
    docker = replacement_docker_prefix(config)
    base = base_compose_command(config, upload_receipt=upload)
    files = [base[i+1] for i, flag in enumerate(base[:-1]) if flag == '-f']
    active_edge=qualified_active_site_edge(config,deps=deps,verified_lock=lock)
    active_files=[*files,old['path']]
    historic = [*base, '-f', str(historical_overlay)]
    if active_edge is not None:
        active_files.append(active_edge['path']);historic+=['-f',active_edge['path']]
        base+=['-f',active_edge['path']]
    baseline = json.loads(check_output(config, deps, base + ['config', '--format', 'json']))

    def render(argv, authority):
        result = json.loads(check_output(config, deps, argv + ['config', '--format', 'json']))
        roles = {'db', 'backend', 'frontend', 'ingress'}
        require(result.get('name') == project and type(result.get('services')) is dict
                and set(result['services']) in (roles, roles | {'preview-worker'})
                and normalize_external_compose(compatibility, result, authority) == baseline,
                'replacement Compose differs from signed deployment')
        if 'preview-worker' in result['services']:
            compatibility['without_preview'](result)
        return result

    historic_model = render(historic, old)
    runtime = read_runtime_values(config)
    roles = tuple(historic_model['services'])
    new_model, new_command = None, None
    if qualified_new is not None:
        new_command = compose_command(config, upload_receipt=upload)
        new_model = render(new_command, qualified_new)
        require(set(new_model['services']) == set(roles), 'replacement changed the signed roles')

    existing = check_output(config, deps, docker + [
        'ps', '--all', '--quiet', '--no-trunc', '--filter', 'label=com.docker.compose.project=' + project,
    ]).splitlines()
    require(len(existing) == len(set(existing)) and all(HASH.fullmatch(item) for item in existing),
            'replacement project has ambiguous local containers')
    evidence = {}
    locked_images = dict(zip(('backend', 'frontend'), lock_image_refs(lock)))
    locked_images['preview-worker'] = locked_images['backend']
    for role in roles:
        cid = check_output(config, deps, historic + ['ps', '--all', '-q', role])
        if role == 'backend' and backend_transition and not cid:
            continue
        require(HASH.fullmatch(cid) and cid in existing and cid not in [row['id'] for row in evidence.values()],
                'replacement role container differs')
        lines = check_output(config, deps, docker + [
            'container', 'inspect', '--format',
            '{{json .Id}}\n{{json .Config.Labels}}\n{{json .Config.Image}}\n{{json .Image}}\n'
            '{{json .State}}\n{{json .HostConfig.Privileged}}',
            cid,
        ]).splitlines()
        require(len(lines) == 6, 'replacement role inspection is incomplete')
        found, labels, ref, image, state, privileged = (
            json.loads(line, object_pairs_hook=unique_upload_json) for line in lines)
        require(found == cid and type(labels) is dict and type(state) is dict
                and labels.get('com.docker.compose.project') == project
                and labels.get('com.docker.compose.service') == role
                and labels.get('com.docker.compose.oneoff') == 'False'
                and labels.get('com.docker.compose.project.working_dir') == config['compose_project_dir']
                and labels.get('com.docker.compose.project.config_files') in
                    site_edge_expected_compose_labels(active_files,active_edge,role)
                and privileged is False,
                'replacement role authority differs')
        actual_hash = labels.get('com.docker.compose.config-hash')
        expect_hash = check_output(config, deps, historic + ['config', '--hash', role]).split()
        service = historic_model['services'][role]
        identity = 'original'
        if role == 'backend' and new_model is not None:
            current_hash = check_output(config, deps, new_command + ['config', '--hash', role]).split()
            if current_hash == [role, actual_hash]:
                expect_hash = current_hash
                service = new_model['services'][role]
                identity = 'replacement'
        require(type(actual_hash) is str and HASH.fullmatch(actual_hash) and expect_hash == [role, actual_hash]
                and type(ref) is str and ref == service['image']
                and re.fullmatch(r'[A-Za-z0-9./:_-]+@sha256:[a-f0-9]{64}', ref)
                and service.get('platform') == 'linux/amd64'
                and locked_images.get(role, ref) == ref and type(image) is str
                and re.fullmatch(r'sha256:[a-f0-9]{64}', image),
                'replacement role image or config is not signed')
        require(check_output(config, deps, docker + [
            'image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', ref,
        ]) == image + ' linux/amd64', 'replacement local image differs')
        verify_recovery_mounts(config, deps, docker, role, cid, service, runtime)
        verify_upload_container_env(config, deps, docker, role, cid, service)
        running = state.get('Status') == 'running' and state.get('Running') is True
        held = (state.get('Status') in ('created', 'exited') and state.get('Running') is False
                and type(state.get('Pid')) is int and state['Pid'] == 0)
        require(state.get('Paused') is False and state.get('Dead') is False
                and (role != 'db' or (running and (state.get('Health') or {}).get('Status') == 'healthy'
                                     and state.get('Restarting') is False))
                and (role == 'db' or not stopped or (held and state.get('Restarting') is False)),
                'replacement application writers are not stopped or database is unavailable')
        if role == 'backend' and identity == 'replacement' and stopped:
            require(verify_ssd_forward_service_state(config, deps, docker, cid, 'backend',
                                                     allow_prepared_restart=True) in ('created', 'created-armed'),
                    'replacement backend is not the never-started signed candidate')
        evidence[role] = {'id': cid, 'image': image, 'hash': actual_hash,
                          'identity': identity, 'held': held, 'running': running}
    require(set(existing) == {row['id'] for row in evidence.values()}
            and check_output(config, deps, docker + [
                'ps', '--all', '--quiet', '--no-trunc', '--filter', 'label=com.docker.compose.project=' + project,
            ]).splitlines() == existing, 'replacement project has unexpected or changed containers')
    return evidence


def replacement_no_other_writers(config, deps, *, database, roots):
    """Refuse writable external/storage mounts held by any other container."""
    docker = replacement_docker_prefix(config)
    command = docker + ['ps', '--quiet', '--no-trunc']
    ids = check_output(config, deps, command).splitlines()
    require(database in ids and len(ids) == len(set(ids)) and all(HASH.fullmatch(cid) for cid in ids),
            'replacement running Docker inventory is ambiguous')
    protected = {}
    for path in roots:
        require(path.is_absolute() and path.resolve(strict=True) == path and path.is_dir(),
                'replacement protected writer root changed')
        info = path.stat()
        protected[path] = (info.st_dev, info.st_ino)
    for cid in ids:
        if cid == database:
            continue
        lines = check_output(config, deps, docker + [
            'container', 'inspect', '--format',
            '{{json .Id}}\n{{json .Mounts}}\n{{json .HostConfig.Privileged}}\n{{json .HostConfig.Devices}}',
            cid,
        ]).splitlines()
        require(len(lines) == 4, 'replacement cannot qualify another container')
        found, mounts, privileged, devices = (json.loads(item) for item in lines)
        require(found == cid and type(mounts) is list and privileged is False and devices in (None, []),
                'replacement cannot exclude another container as a writer')
        for mount in mounts:
            require(type(mount) is dict and type(mount.get('RW')) is bool,
                    'replacement daemon container mount access unknown')
            if not mount['RW'] or mount.get('Type') == 'tmpfs':
                continue
            require(mount.get('Type') in ('bind', 'volume') and type(mount.get('Source')) is str
                    and mount['Source'].startswith('/'), 'replacement unsupported writable Docker mount')
            path = Path(mount['Source']).resolve(strict=True)
            selected = path.stat()
            ancestors = {(info.st_dev, info.st_ino) for item in path.parents for info in (item.stat(),)}
            require(not any(
                path == root or path in root.parents or root in path.parents
                or selected.st_dev == identity[0] or identity in ancestors
                for root, identity in protected.items()
            ), 'replacement found another writable Docker mount on protected storage')
    require(check_output(config, deps, command).splitlines() == ids,
            'replacement running Docker inventory changed')


def replacement_boot_id():
    value = Path('/proc/sys/kernel/random/boot_id').read_text(encoding='ascii').strip()
    require(re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', value),
            'replacement Linux boot identity unavailable')
    return value


def replacement_marker_state(marker, claimant, operation):
    """Authenticate canonical marker inode and owned provisional hardlink."""
    found = []
    tag = 'user.homecloud.replacement-operation'
    for path in (marker, claimant):
        if not os.path.lexists(path):
            continue
        before = path.lstat()
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            info = os.fstat(fd)
            require(os.path.samestat(info, before) and stat.S_ISREG(info.st_mode)
                    and (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (ROOT_UID, ROOT_GID, 0o600)
                    and info.st_nlink in (1, 2) and os.listxattr(fd) == [tag]
                    and os.getxattr(fd, tag) == operation.encode('ascii')
                    and os.pread(fd, 128, 0) == b'homecloud-maintenance-v1\n'
                    and os.path.samestat(info, path.lstat()),
                    'replacement maintenance inode belongs to another operation')
            found.append((path, info.st_dev, info.st_ino, info.st_nlink))
        finally:
            os.close(fd)
    require(not found or (all(item[1:3] == found[0][1:3] for item in found)
                          and all(item[3] == len(found) for item in found)),
            'replacement maintenance marker has an unowned alias')
    return found


def acquire_replacement_marker(marker, claimant, operation):
    found = replacement_marker_state(marker, claimant, operation)
    if not found:
        replacement_publish_exclusive(claimant, b'homecloud-maintenance-v1\n', operation=operation)
        found = replacement_marker_state(marker, claimant, operation)
    if marker not in [entry[0] for entry in found]:
        os.link(claimant, marker, follow_symlinks=False)
        fsync_dir(marker.parent)
        found = replacement_marker_state(marker, claimant, operation)
    if claimant in [entry[0] for entry in found]:
        claimant.unlink()
        fsync_dir(claimant.parent)
    found = replacement_marker_state(marker, claimant, operation)
    require(len(found) == 1 and found[0][0] == marker, 'replacement maintenance not established')
    return list(found[0][1:3])


def check_replacement_foreign_state(directory):
    replacement_private_dir(directory, 0o711)
    require(not any(name in ('restore.pending.json', 'postgres-transition.pending.json', 'site-edge.pending.json')
                    or name.startswith('restore-migration.') for name in os.listdir(directory))
            and not journal_exists() and not os.path.lexists(checkpoint_intent())
            and not os.path.lexists(BASE_DIR / 'inbox' / 'request.json')
            and not os.path.lexists(BASE_DIR / 'status' / 'archiving.json'),
            'another maintenance operation prevents replacement')
    status = BASE_DIR / 'status' / 'current.json'
    if os.path.lexists(status):
        receipt = read_json_root(status, 0o640, GID, 4096)
        require(receipt.get('status') in ('INSTALLED', 'STOP'), 'unfinished update prevents replacement')


class SignedExternalReplacement:
    """Installed signed replacement operation; an archive supplies bytes only."""

    def __init__(self, config, deps, key, installed, signed, project, runtime_hash, locks, modules,
                 generation, source_key):
        self.config, self.deps, self.key, self.lock, self.signed = config, deps, key, installed, signed
        self.project, self.runtime_hash, self.locks = project, runtime_hash, locks
        self.root, self.state = CONFIG_PATH.parent, CONFIG_PATH.parent / 'maintenance'
        self.plan_dir = self.root / 'replacement-plans' / source_key
        self.source_key, self.generation = source_key, generation
        self.channel = active_channel(config)
        self.preflight = load_signed_module(config, installed, 'preflight.py', directory='deploy/linux')
        self.compatibility = load_signed_module(config, installed, 'update-compatibility.py')
        self.storage, self.restore = modules['recovery_storage'], modules['restore_storage']
        self.backup, self.reconcile, self.recovery = modules['backup_production'], modules['reconcile'], modules['recovery_config']
        self.limits = self.restore.EXTERNAL_BYTES_LIMITS
        require_clean_ssd_baseline(config, installed, self.compatibility)
        self.plan_anchor = replacement_private_dir(self.plan_dir)
        self.approved_paths = {
            'request': self.plan_dir / 'request.json',
            'old_profile': self.plan_dir / 'previous-profile.json',
            'old_overlay': self.plan_dir / 'previous-overlay.json',
            'desired_profile': self.plan_dir / 'desired-profile.json',
            'source_receipt': self.root / 'recovery-verified' / 'sources' / source_key / (generation + '.json'),
            'policy': self.root / 'recovery-policy.env',
            'fstab': Path('/etc/fstab'),
        }
        self.approved = {name: self.read_input(name) for name in self.approved_paths}
        self.request = parse_replacement_request(
            self.approved['request'], channel=self.channel, project=project,
            manifest_sha256=installed['manifest_sha256'], runtime_sha256=runtime_hash,
            generation=generation, source_key=source_key)
        self.operation = replacement_sha(self.approved['request'])
        require(all(replacement_sha(self.approved[name]) == self.request[name + '_sha256']
                    for name in ('old_profile', 'old_overlay', 'desired_profile', 'source_receipt')),
                'replacement selected input hashes differ')
        original, _writers, registry = self.preflight['_ext_parse_profile'](self.approved['old_profile'])
        require(source_key in original, 'replacement old source is not enrolled')
        self.old_authority = self.backup.ordinary_external_source_authority(
            original[source_key], qualify_identity=self.preflight['_ext_identity'])
        self.plan = self.preflight['plan_external_recovery_replacement'](
            self.approved['old_profile'], self.approved['desired_profile'], key=source_key,
            expected_old_profile_sha256=self.request['old_profile_sha256'],
            expected_original_source_sha256=self.old_authority,
        )
        self.reference = self.backup.parse_ordinary_source_receipt(
            self.approved['source_receipt'], channel=self.channel, project=project, source_key=source_key,
            generation=generation, source_authority=self.old_authority, limits=self.limits)
        new = self.plan['new_source']
        verify_replacement_fstab(self.approved['fstab'], source_key, new['filesystemUuid'], new['filesystemType'])
        self.upload = read_upload_lifecycle_contract(config, installed)
        require(self.upload['mode'] == 'on', 'replacement requires signed SSD ON')
        self.inventory = read_upload_lifecycle_inventory()[1]
        self.historic = replacement_old_binding(self.root, self.request, self.approved['old_overlay'], self.upload)
        self.policy = self.recovery.parse_user_backup_policy(self.approved['policy'], ordinary_ssd=True)
        self.stage = REPLACEMENT_STAGE_BASE / source_key
        self.final = REPLACEMENT_FINAL_BASE / source_key
        self.extent = {'version': 1, 'role': 'replacement', 'path': str(self.stage),
                       'source_key': source_key, 'source_authority': self.old_authority, 'identity': new}
        self.system_paths = tuple(dict.fromkeys((
            Path(config['compose_project_dir']), self.root, BASE_DIR,
            *(Path(record[field]) for name in ('ssd', 'hdd', 'upload') for record in [self.inventory[name]]
              for field in ('mount', 'data') if field in record),
        )))
        self.protected = (
            *self.system_paths, *(REPLACEMENT_FINAL_BASE / name for name in original if name != source_key),
            *((Path('/mnt/homecloud-guest-registry'),) if registry is not None else ()),
        )
        self.protected_uuids = {
            row['filesystemUuid'] for row in original.values()
        } | {
            self.inventory[name]['uuid'].lower() for name in ('ssd', 'hdd', 'upload')
        } | ({registry['filesystemUuid']} if registry is not None else set())
        paths = self.policy
        self.offsite_root = paths['BACKUP_OFFSITE_MOUNT']
        self.keys = tuple(Path(paths[name]) for name in ('BACKUP_AGE_RECIPIENTS_FILE', 'BACKUP_AGE_IDENTITY_FILE'))
        local, offsite_mount = Path(paths['BACKUP_PRODUCTION_DIR']), Path(self.offsite_root)
        def overlaps(left, right):
            return left == right or left in right.parents or right in left.parents
        # Exact same policy shape as ordinary SSD backup. Source approval
        # does not authorize either staging keys or plaintext below app data.
        require(not overlaps(local, offsite_mount)
                and not any(overlaps(outer, inner) for outer in (local, offsite_mount) for inner in self.protected
                            if inner != Path('/'))
                and self.keys[0] != self.keys[1]
                and not any(overlaps(path, protected) for path in self.keys
                            for protected in (local, offsite_mount, Path(config['compose_project_dir']),
                                              BASE_DIR, *(Path(self.inventory[role]['data']) for role in (
                                                  'ssd','hdd','upload')))),
                'replacement local/offsite or key roots overlap protected data')
        self.offsite_data = (local, offsite_mount, *(key.parent for key in self.keys))
        self.qualification = self.protected + self.offsite_data
        for path in (self.stage, self.final, *self.offsite_data, *self.keys):
            require(path.is_absolute() and path != Path('/') and path.resolve(strict=True) == path,
                    'replacement physical path is not canonical')
        self.physical = self.observe_system_disks()
        self.offsite = self.observe_offsite()
        self.marker = self.state / 'maintenance.inhibit'
        self.claimant = self.plan_dir / ('marker-' + self.request['attempt'])
        self.journal = ReplacementJournal(self.state / REPLACEMENT_PENDING,
                                          self.plan_dir / ('receipt-' + self.request['attempt'] + '.json'),
                                          self.operation, self.prove_signed)
        self.stack = ExitStack()
        self.payload = None
        self.binding = None
        self.expected_new = None
        self.mount_state = None
        self.fences = None
        self.progress = 'ADMISSION'

    def read_input(self, name):
        path = self.approved_paths[name]
        verify_deployment_parents(path)
        return read_upload_config_bytes(path, 0o644 if name == 'fstab' else 0o600, 65536)

    def prove_signed(self):
        verify_ssd_rollback_locks(self.locks)
        check_replacement_foreign_state(self.state)
        require(load_config() == self.config and load_public_key() == self.key
                and active_channel(self.config) == self.channel
                and verify_recovery_runtime(self.config, self.key, signed_updates=True)
                    == (self.project, self.runtime_hash)
                and verify_local_deployment(self.config, self.deps, self.key) == (self.lock, self.signed)
                and read_installed_lock() == (self.lock, self.signed)
                and read_upload_lifecycle_contract(self.config, self.lock) == self.upload
                and read_upload_lifecycle_inventory()[1] == self.inventory,
                'replacement signed authority changed')
        require_bound_runtime_launcher(self.config, self.lock)
        require(replacement_private_dir(self.plan_dir) == self.plan_anchor
                and all(self.read_input(name) == raw for name, raw in self.approved.items()),
                'replacement operator approval changed')
        require(os.stat('/proc/self/ns/mnt').st_ino == os.stat('/proc/1/ns/mnt').st_ino,
                'replacement must run in the host mount namespace')

    def observe_system_disks(self):
        physical = self.storage.qualify_upload_physical(self.inventory, self.preflight)
        runtime = read_runtime_values(self.config)
        coupled = {'db': ('ssd', 'SSD_DB_DIR', self.inventory['postgres_uid'], self.inventory['postgres_gid']),
                   'backend': ('hdd', 'HDD_STORAGE_DIR', 1001, 65533)}
        result = {}
        for role, (inventory_name, label, uid, gid) in coupled.items():
            disk = self.inventory[inventory_name]
            require(disk['data'] == runtime[label], 'replacement internal bind differs from signed runtime')
            self.preflight['check_disk'](disk, role)
            self.preflight['check_data_directory'](disk['data'], disk, uid, gid)
            self.preflight['check_gate_files'](role, disk, uid, gid, str(self.root),
                **({'upload_uuid': self.inventory['upload']['uuid']} if role == 'backend' else {}))
            data = Path(disk['data'])
            device = self.storage.ordinary_path_device(data)
            fd = os.open(data, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            try:
                info = os.fstat(fd)
                require(os.path.samestat(info, data.lstat()) and info.st_dev == device
                        and (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (uid, gid, 0o700),
                        'replacement protected directory changed')
                birth = self.preflight['_ext_birthday_ns'](self.preflight['_ext_command'](
                    ['/usr/bin/stat', '-L', '--format', '%w', '--', f'/proc/self/fd/{fd}'], pass_fds=(fd,)))
                require(birth > 0 and os.path.samestat(info, data.lstat()),
                        'replacement protected directory lacks stable identity')
                result[role] = [device, info.st_ino, birth]
            finally:
                os.close(fd)
        return {**result, 'upload': physical}

    def observe_offsite(self):
        paths = self.policy
        return self.storage.qualify_ordinary_offsite(
            Path(paths['BACKUP_PRODUCTION_DIR']), Path(paths['BACKUP_OFFSITE_DIR']), Path(self.offsite_root),
            paths['BACKUP_OFFSITE_FILESYSTEM_UUID'], self.protected, self.preflight,
            data_paths=[Path(self.inventory[role]['data']) for role in ('ssd', 'hdd', 'upload')],
            key_paths=self.keys, writable=False,
        )

    def prove_disjoint(self, fd):
        old = self.plan['old_source']['filesystemUuid']
        mapping = self.preflight['_ext_uuid_devices']()
        current = self.plan['new_source']['filesystemUuid']
        device = os.fstat(fd).st_dev
        require(not mapping.get(old) and mapping.get(current) == {device}
                and device not in set().union(*(mapping.get(uuid, set()) for uuid in self.protected_uuids)),
                'old source is still present or replacement block identity is ambiguous')
        protected_devices = {self.storage.ordinary_path_device(path) for path in self.qualification}
        require(device not in protected_devices and self.storage.ordinary_block_roots(device).isdisjoint(
            set().union(*(self.storage.ordinary_block_roots(value) for value in protected_devices))),
            'replacement shares a physical backing device with protected data')

    def open_payload(self):
        paths, off = self.policy, self.offsite
        require(paths['BACKUP_OFFSITE_FILESYSTEM_UUID'] not in self.protected_uuids,
                'replacement offsite UUID aliases protected data')
        remote, remote_pin = self.backup.open_ordinary_inspection_root(
            self.stack, paths['BACKUP_OFFSITE_DIR'], off['offsite_identity'])
        workspace, workspace_pin = self.backup.open_ordinary_inspection_root(
            self.stack, paths['BACKUP_PRODUCTION_DIR'], off['local_identity'])
        key, key_pin = self.backup.open_ordinary_inspection_key(self.stack, self.keys[1])

        def check_remote(fd):
            remote_pin(fd)
            key_pin()

        ref = self.reference['ref']
        cipher, initial_pin = self.backup.open_ordinary_archive_file(
            self.stack, remote, ('external-v1', self.source_key, self.generation, 'source.age'),
            revalidate_root=check_remote,
        )
        signature = self.backup.external_payload_fd_signature(os.fstat(cipher))

        def stable_cipher(fd):
            initial_pin(fd)
            require(fd == cipher and self.backup.external_payload_fd_signature(os.fstat(cipher)) == signature,
                    'replacement encrypted source changed')
        self.payload = {
            'remote': remote, 'workspace': workspace, 'key': key, 'cipher': cipher, 'cipher_pin': stable_cipher,
            'remote_pin': check_remote, 'workspace_pin': workspace_pin,
        }

    def source_manifest(self):
        a = self.payload
        return self.backup.verify_external_generation_bytes(
            a['cipher'], expected_ref=self.reference['ref'], identity_file=a['key'],
            revalidate_cipher=a['cipher_pin'], limits=self.limits)

    def source_keywords(self):
        return {'protected_paths': self.qualification, 'protected_uuids': self.protected_uuids}

    def prospective(self, fd, verify):
        verify(fd)
        self.prove_disjoint(fd)
        intended = self.preflight['qualify_external_replacement_prospective'](
            self.approved_paths['desired_profile'], old_profile=self.approved['old_profile'],
            desired_profile=self.approved['desired_profile'], old_binding=self.historic, plan=self.plan,
            expected_original_source_sha256=self.old_authority, approval=self.extent,
            target_fd=fd, revalidate_target=verify, protected_paths=self.system_paths,
        )
        verify(fd)
        return intended

    def final_binding(self):
        result = self.preflight['qualify_external_profile'](
            self.approved_paths['desired_profile'], protected_paths=self.system_paths)
        raw = replacement_bytes(result)
        profile = self.request['desired_profile_sha256']
        digest = replacement_sha(raw)
        authority = replacement_sha(canonical({'profile_sha256': profile, 'overlay_sha256': digest}).encode())
        return {'path': self.historic['path'], 'sha256': digest, 'authority_sha256': authority,
                'backend': result['services']['backend'], 'payload': raw, 'ssd': self.upload}

    def mounted_final(self):
        current = self.preflight['_ext_mountinfo']()
        selected = str(self.final)
        return any(self.preflight['_ext_decode'](line.split(' - ', 1)[0].split()[4]) == selected
                   for line in current.splitlines())

    def stage_descriptor(self, fd):
        info = os.fstat(fd)
        inode = info.st_ino if info.st_ino < 2**63 else info.st_ino - 2**64
        return {'device': str(info.st_dev), 'inode': str(inode), 'mount_id': self.restore.external_mount_id(fd)}

    @contextmanager
    def open_target(self, phase, *, initial=False):
        if initial:
            require(not self.mounted_final(), 'replacement requires a vacant old canonical mount path')
            with self.preflight['qualify_external_recovery_extent'](self.extent, **self.source_keywords()) as target:
                self.prove_disjoint(target[0])
                # Empty/admission role additionally requires product ownership.
                self.preflight['_ext_move_backend_root'](target[0])
                yield (*target, False)
            return
        final = self.mounted_final()
        args = self.binding
        require(args is not None, 'replacement mounted resume requires a durable plan')
        helper = ('reopen_external_replacement_final_mount' if final else
                  'reopen_external_replacement_staging_mount')
        owned = self.journal.load()
        epoch = owned['mount_epochs'][-1]

        def approve(observed):
            self.prove_signed()
            journal = self.journal.load()
            require(observed['phase'] == phase and observed['recorded_boot_id'] == epoch['boot_id']
                    and observed['recorded_descriptor'] == epoch['descriptor']
                    and observed['approval'] == self.extent
                    and journal['binding'] == args and journal['history'][-1]['phase'] == phase
                    and journal['mount_epochs'][-1] == epoch,
                    'replacement physical reopening lacks exact durable authority')
            return True

        with self.preflight[helper](
                self.extent, recorded_descriptor=epoch['descriptor'], recorded_boot_id=epoch['boot_id'],
                phase=phase, revalidate_resume=approve, **self.source_keywords()) as (fd, prove):
            self.prove_disjoint(fd)
            reopened = prove()
            current = {'boot_id': reopened['boot_id'], 'descriptor': reopened['new_descriptor']}
            if current == epoch:
                def check(observed):
                    require(observed == fd, 'replacement reopened descriptor differs')
                    prove()
                check(fd)
                yield fd, check, final
                return
            # The native adapter already independently proved the same UUID,
            # filesystem root/inode/birthtime/device and actual new kernel boot.
            # Bind that boot's mount ID before admitting any effect; repeated
            # remount on this same new boot must not inherit the initial approval.
            self.journal.record_mount_epoch(phase, epoch, current)
        with self.open_target(phase) as target:
            yield target

    def approval_pair(self):
        active_profile = read_upload_config_bytes(self.root / EXTERNAL_PROFILE_NAME, 0o600, 16384)
        active_overlay = read_upload_config_bytes(self.root / EXTERNAL_OVERLAY_NAME, 0o600, 32768)
        pair = replacement_sha(active_profile), replacement_sha(active_overlay)
        possible = (
            (self.request['old_profile_sha256'], self.request['old_overlay_sha256']),
            (self.request['desired_profile_sha256'], self.request['old_overlay_sha256']),
            (self.request['desired_profile_sha256'], self.binding['new_overlay_sha256']),
        )
        require(pair in possible, 'replacement current profile/overlay cannot be reconciled')
        return possible.index(pair)

    def observe_roles(self, *, new=False, transition=False, stopped=False):
        return replacement_runtime_inventory(
            self.config, self.deps, self.lock, self.project, self.upload, self.historic,
            self.approved_paths['old_overlay'], qualified_new=self.expected_new if new else None,
            backend_transition=transition, stopped=stopped)

    def initial_binding(self):
        self.prove_signed()
        require(not os.path.lexists(self.marker) and not os.path.lexists(self.claimant)
                and not os.path.lexists(self.root / EXTERNAL_PENDING_NAME),
                'replacement requires a vacant maintenance area and no ordinary profile enrollment')
        require(read_upload_config_bytes(self.root / EXTERNAL_PROFILE_NAME, 0o600, 16384) == self.approved['old_profile']
                and read_upload_config_bytes(self.root / EXTERNAL_OVERLAY_NAME, 0o600, 32768) == self.approved['old_overlay'],
                'replacement approval is not the active historical profile')
        with self.open_target('ARMED', initial=True) as (fd, check, _):
            desired = self.prospective(fd, check)
            target = self.stage_descriptor(fd)
            with self.preflight['pin_native_external_replacement_mount_move'](
                    self.extent, fd, revalidate_target=check, **self.source_keywords(),
                    revalidate_move_authority=lambda: False):
                pass
        roles = self.observe_roles()
        replacement_applied_history(self.config, self.deps, self.compatibility, self.lock,
                                    self.upload, roles['db']['id'])
        replacement_pending_proof(self.config, self.deps, self.lock, self.storage.UPLOAD_PENDING_SCHEMA,
                                  roles['db']['id'])
        # Verify the authentic complete ciphertext/index before stopping any service.
        self.manifest = self.source_manifest()
        self.prove_signed()
        return {'boot_id': replacement_boot_id(), 'target': target,
                'new_overlay_sha256': desired['sha256'], 'new_authority_sha256': desired['authority_sha256'],
                'disk_sha256': replacement_sha(replacement_bytes(self.physical)),
                'role_ids': {role: row['id'] for role, row in roles.items()}}

    def verify_binding(self, phase):
        a = self.binding
        require(type(a) is dict and set(a) == {'boot_id', 'target', 'new_overlay_sha256', 'new_authority_sha256',
                                               'disk_sha256', 'role_ids'}
                and all(type(a[name]) is str and HASH.fullmatch(a[name]) for name in (
                    'new_overlay_sha256', 'new_authority_sha256', 'disk_sha256'))
                and type(a['target']) is dict and type(a['role_ids']) is dict
                and {'db','backend','frontend','ingress'}.issubset(a['role_ids'])
                and set(a['role_ids']) <= {'db','backend','frontend','ingress','preview-worker'}
                and all(type(cid) is str and HASH.fullmatch(cid) for cid in a['role_ids'].values())
                and len(set(a['role_ids'].values())) == len(a['role_ids'])
                and a['disk_sha256'] == replacement_sha(replacement_bytes(self.observe_system_disks()))
                and not os.path.lexists(self.root / EXTERNAL_PENDING_NAME),
                'replacement durable scope or protected disks changed')
        if phase == 'ARMED':
            with self.open_target(phase, initial=True) as (fd, check, _):
                epoch = self.journal.load()['mount_epochs'][-1]
                observed = {'boot_id': replacement_boot_id(), 'descriptor': self.stage_descriptor(fd)}
                require(observed['descriptor']['device'] == epoch['descriptor']['device']
                        and observed['descriptor']['inode'] == epoch['descriptor']['inode']
                        and (observed['boot_id'] != epoch['boot_id'] or observed == epoch),
                        'armed replacement must retain the original empty staging extent')
                desired = self.prospective(fd, check)
                if observed != epoch:
                    self.journal.record_mount_epoch(phase, epoch, observed)
                with self.preflight['pin_native_external_replacement_mount_move'](
                        self.extent, fd, revalidate_target=check, **self.source_keywords(),
                        revalidate_move_authority=lambda: False):
                    # Read-only native readiness: vacant target and private boundaries.
                    pass
        else:
            with self.open_target(phase) as (fd, check, final):
                desired = self.final_binding() if final else self.prospective(fd, check)
                check(fd)
                self.prove_disjoint(fd)
        require((desired['sha256'], desired['authority_sha256']) == (
            a['new_overlay_sha256'], a['new_authority_sha256']), 'replacement next signed derived binding changed')
        self.expected_new = desired

    def marker_proof(self, expected, *, may_clear=False):
        found = replacement_marker_state(self.marker, self.claimant, self.operation)
        if not found and may_clear:
            return False
        require(len(found) == 1 and found[0][0] == self.marker
                and list(found[0][1:3]) == expected, 'replacement lost its owned writer inhibitor')
        return True

    def prove_roles(self, phase, proofs, *, strict_stopped):
        pair = self.approval_pair()
        new = pair == 2
        replacement_backend = REPLACEMENT_PHASES.index(phase) >= REPLACEMENT_PHASES.index('PREPARING_START')
        roles = self.observe_roles(new=new, transition=replacement_backend, stopped=strict_stopped)
        wanted = self.binding['role_ids']
        require(all((role == 'backend' and replacement_backend) or roles.get(role, {}).get('id') == cid
                    for role, cid in wanted.items()),
                'replacement signed daemon service identities changed')
        if replacement_backend:
            current = roles.get('backend')
            if current is not None:
                require(current['id'] == wanted['backend'] or current['identity'] == 'replacement',
                        'replacement found unauthorized backend incarnation')
        if 'START_READY' in proofs:
            require(roles.get('backend', {}).get('id') == proofs['START_READY'].get('backend_id')
                    and roles['backend']['identity'] == 'replacement',
                    'replacement prepared backend changed')
        return roles

    def verify(self, phase, proofs):
        self.progress = phase
        self.prove_signed()
        self.verify_binding(phase)
        require(self.observe_offsite() == self.offsite, 'replacement offsite authority changed')
        pair = self.approval_pair()
        index = REPLACEMENT_PHASES.index(phase)
        if index < REPLACEMENT_PHASES.index('PUBLISHING'):
            require(pair == 0, 'replacement profile changed before authorized publication')
        elif index > REPLACEMENT_PHASES.index('PUBLISHING'):
            require(pair == 2, 'replacement active profile does not match the final verified source')
        if phase == 'ARMED':
            replacement_marker_state(self.marker, self.claimant, self.operation)
            self.prove_roles(phase, proofs, strict_stopped=False)
        else:
            expected = proofs['FENCED'].get('marker')
            require(type(expected) is list and len(expected) == 2
                    and all(type(item) is int and item > 0 for item in expected), 'replacement has no durable writer fence')
            clear = phase in ('ACTIVATION_AUTHORIZED', 'ACTIVE', 'COMPLETE')
            if clear:
                require(proofs.get('ACTIVATION_AUTHORIZED') == {
                    'backend_id': proofs['START_READY']['backend_id'],
                    'index_sha256': self.reference['ref']['index_sha256'],
                    'source_receipt_sha256': self.request['source_receipt_sha256'],
                }, 'replacement lacks durable final byte/startup authorization')
            owned = self.marker_proof(expected, may_clear=clear)
            require(phase not in ('ACTIVE', 'COMPLETE') or not owned,
                    'replacement activation inconsistent with durable inhibitor')
            self.prove_roles(phase, proofs, strict_stopped=owned)

    def stop_writers(self):
        phase, proofs = self.journal.read()
        require(phase == 'ARMED', 'replacement writer stop requested after fencing')
        self.verify(phase, proofs)
        known = self.binding['role_ids']
        database = known['db']
        factory = lambda deadline: SSDDrainPostgresSession(
            replacement_psql(self.config, database), compose_env(self.config), deadline, external=True,
            **({'management':True,'management_restore':True} if 'ExternalLibraryManagement1792834000000' in self.lock.get('schema_migrations',[]) else {}))

        def prove_drain():
            self.prove_signed()
            require(self.approval_pair() == 0, 'original authority changed during replacement drain')
            self.prove_roles(phase, proofs, strict_stopped=False)

        with ssd_update_drain(factory, prove_drain, timeout=120) as confirm_drain:
            marker = acquire_replacement_marker(self.marker, self.claimant, self.operation)
            self.marker_proof(marker)
            close_active_site_edge(self.config,self.deps,lock_fds=self.locks)
            # Fixed exact IDs; no Compose actions read from historical approval.
            for role in ('ingress', 'frontend', 'preview-worker', 'backend'):
                if role in known:
                    check_output(self.config, self.deps, replacement_docker_prefix(self.config) + [
                        'stop', '--time', '20', known[role],
                    ], timeout=25)
            self.prove_roles(phase, proofs, strict_stopped=True)
            confirm_drain()
            replacement_pending_proof(self.config, self.deps, self.lock, self.storage.UPLOAD_PENDING_SCHEMA, database)
            self.marker_proof(marker)
        return {'marker': marker}

    def acquire_fences(self):
        if self.fences is not None:
            return
        physical = self.physical
        paths = (Path(self.inventory['hdd']['data']), Path(self.inventory['upload']['data']))
        signatures = (physical['backend'], physical['upload']['workspace_identity'])
        held = ExitStack()
        try:
            proofs = []
            for root, expected in zip(paths, signatures):
                fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
                held.callback(os.close, fd)
                info = os.fstat(fd)
                mount = self.restore.external_mount_id(fd)
                require([info.st_dev, info.st_ino] == list(expected[:2]), 'replacement writer lock mount differs')
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                proofs.append((root, fd, mount))
            require(proofs[0][2] != proofs[1][2], 'replacement writer roots alias')
            self.fences = held, tuple(proofs)
            self.check_fences()
        except BaseException:
            self.fences = None
            held.close()
            raise

    def check_fences(self):
        require(self.fences is not None, 'replacement writer locks are not held')
        for root, fd, mount in self.fences[1]:
            self.storage.verify_upload_workspace_flock(fd, root, mount_id=mount)
        root, fd, _mount = self.fences[1][1]
        self.storage.upload_empty_inventory(fd, root, self.physical['upload'])

    def release_fences(self):
        if self.fences is not None:
            self.fences[0].close()
            self.fences = None

    def check_cutover(self, phase, proofs):
        self.prove_signed()
        self.marker_proof(proofs['FENCED']['marker'])
        self.prove_roles(phase, proofs, strict_stopped=True)
        writer_roots = (
            Path(self.inventory['hdd']['data']), Path(self.inventory['upload']['data']),
            *(path for path in self.protected if path.parent == REPLACEMENT_FINAL_BASE
              or path == Path('/mnt/homecloud-guest-registry')),
            self.final if self.mounted_final() else self.stage,
        )
        replacement_no_other_writers(self.config, self.deps, database=self.binding['role_ids']['db'],
                                     roots=writer_roots)
        replacement_pending_proof(self.config, self.deps, self.lock, self.storage.UPLOAD_PENDING_SCHEMA,
                                  self.binding['role_ids']['db'])
        self.check_fences()

    def compare_contents(self, fd, check):
        if not hasattr(self, 'manifest'):
            self.manifest = self.source_manifest()
        self.restore.verify_external_snapshot_bytes(fd, self.manifest, revalidate_source=check,
                                                   limits=self.limits, backend_access=True)

    def pulse_target(self, phase, proofs, fd, verify):
        deadline = 0
        target = self.final if self.mounted_final() else self.stage
        initial = self.stage_descriptor(fd)

        def check(observed):
            nonlocal deadline
            require(observed == fd and self.stage_descriptor(fd) == initial
                    and os.path.samestat(target.lstat(), os.fstat(fd)),
                    'replacement byte target descriptor changed')
            self.marker_proof(proofs['FENCED']['marker'])
            self.verify_kernel_fences()
            if time.monotonic() >= deadline:
                verify(fd)
                self.check_cutover(phase, proofs)
                self.prove_disjoint(fd)
                deadline = time.monotonic() + 15
        check(fd)
        return check

    def verify_kernel_fences(self):
        require(self.fences is not None, 'replacement writer locks not held')
        for root, fd, mount in self.fences[1]:
            self.storage.verify_upload_workspace_flock(fd, root, mount_id=mount)

    def prepare_backend(self, phase, proofs):
        self.check_cutover(phase, proofs)
        roles = self.prove_roles(phase, proofs, strict_stopped=True)
        if roles.get('backend', {}).get('identity') != 'replacement':
            command = compose_command(self.config, 'up', '--no-start', '--no-deps', '--force-recreate',
                                      '--no-build', '--pull', 'never', 'backend', upload_receipt=self.upload)
            check_output(self.config, self.deps, command, timeout=150)
        verified = self.prove_roles(phase, proofs, strict_stopped=True)
        require(verified.get('backend', {}).get('identity') == 'replacement'
                and verified['backend']['id'] != self.binding['role_ids']['backend'],
                'replacement did not create an exact never-started backend')
        cid = verified['backend']['id']
        docker = replacement_docker_prefix(self.config)
        check_output(self.config, self.deps, docker + ['update', '--restart=no', cid])
        require(verify_ssd_forward_service_state(self.config, self.deps, docker, cid, 'backend') == 'created',
                'replacement backend must remain stopped across a daemon restart')
        return cid

    def post_activation(self, proofs):
        desired = self.expected_new
        require(qualified_external_compose(self.config, self.lock) == desired,
                'replacement active qualified authority changed')
        observed = qualify_upload_runtime(self.config, self.deps, self.lock, self.project, expected_receipt=self.upload)
        expected = {**self.binding['role_ids'], 'backend': proofs['START_READY']['backend_id']}
        require({name: row['container_id'] for name, row in observed['containers'].items()} == expected,
                'replacement health acknowledgement changed exact services')
        replacement_applied_history(self.config, self.deps, self.compatibility, self.lock,
                                    self.upload, expected['db'])

    def verify_before_start(self, phase, proofs):
        self.acquire_fences()
        self.check_cutover(phase, proofs)
        with self.open_target(phase) as (fd, verify, final):
            require(final, 'replacement source must be in its qualified final mount')
            self.compare_contents(fd, self.pulse_target(phase, proofs, fd, verify))
            verify(fd)
        self.check_cutover(phase, proofs)
        verify_replacement_fstab(self.read_input('fstab'), self.source_key,
                                 self.plan['new_source']['filesystemUuid'],
                                 self.plan['new_source']['filesystemType'])
        return {'backend_id': proofs['START_READY']['backend_id'],
                'index_sha256': self.reference['ref']['index_sha256'],
                'source_receipt_sha256': self.request['source_receipt_sha256']}

    def activate(self, proofs):
        marker = proofs['FENCED']['marker']
        cleared_here = self.marker_proof(marker, may_clear=True)
        if cleared_here:
            require(self.verify_before_start('ACTIVATION_AUTHORIZED', proofs) == proofs['ACTIVATION_AUTHORIZED'],
                    'replacement authorized physical activation differs')
            self.marker_proof(marker)
            self.marker.unlink()
            fsync_dir(self.marker.parent)
        self.release_fences()
        require(not self.marker_proof(marker, may_clear=True), 'replacement writer inhibitor was not cleared')
        self.prove_signed()
        before = self.prove_roles('ACTIVATION_AUTHORIZED', proofs, strict_stopped=False)
        if not cleared_here and all(role == 'db' or row['held'] for role, row in before.items()):
            # A prior attempt may have cleared inhibition immediately after
            # durable authorization, but crashed before a service started.
            # Re-observe the approved bytes before beginning that startup.
            with self.open_target('ACTIVATION_AUTHORIZED') as (fd, prove, final):
                require(final, 'replacement startup requires approved final mount')
                self.compare_contents(fd, prove)
                prove(fd)
            require(self.prove_roles('ACTIVATION_AUTHORIZED', proofs, strict_stopped=False) == before,
                    'replacement services changed before authorized startup')
        expected = {**self.binding['role_ids'], 'backend': proofs['START_READY']['backend_id']}
        docker = replacement_docker_prefix(self.config)
        for role in ('backend', 'preview-worker', 'frontend', 'ingress'):
            if role not in expected:
                continue
            check_output(self.config, self.deps, docker + ['start', expected[role]], timeout=35)
            ready = time.monotonic() + 100
            while check_output(self.config, self.deps, docker + [
                    'container', 'inspect', '--format', '{{.State.Health.Status}}', expected[role],
            ], timeout=10) != 'healthy':
                require(time.monotonic() < ready, 'replacement role did not become healthy in order')
                time.sleep(2)
        check_output(self.config, self.deps, docker + ['update', '--restart=unless-stopped', expected['backend']])
        require(check_output(self.config, self.deps, docker + [
            'container', 'inspect', '--format', '{{.HostConfig.RestartPolicy.Name}}', expected['backend'],
        ]) == 'unless-stopped', 'replacement did not restore the signed backend restart policy')
        deadline = time.monotonic() + 180
        while True:
            try:
                self.post_activation(proofs)
                break
            except Refusal:
                require(time.monotonic() < deadline, 'replacement services did not become healthy')
                time.sleep(2)

    def transition(self, current, target, proofs):
        self.progress = target
        if target == 'FENCED':
            return self.stop_writers()
        if target == 'ACTIVE':
            self.activate(proofs)
            return {'ready': True}
        if target == 'COMPLETE':
            self.post_activation(proofs)
            return {'healthy': True}
        self.acquire_fences()
        self.check_cutover(current, proofs)
        if target in ('COPYING', 'MOVING', 'PUBLISHING', 'QUARANTINING', 'PREPARING_START'):
            return {'authorized': True}
        if target == 'VERIFIED_BYTES':
            with self.open_target(current) as (fd, verify, final):
                require(not final, 'replacement bytes cannot be initially written at the served path')
                check = self.pulse_target(current, proofs, fd, verify)
                with os.scandir(fd) as entries:
                    empty = next(entries, None) is None
                if empty:
                    a = self.payload
                    self.backup.prepare_ordinary_replacement_bytes(
                        a['remote'], a['workspace'], fd, approved_source_receipt=self.reference,
                        identity_file=a['key'], revalidate_offsite=a['remote_pin'],
                        revalidate_stage=a['workspace_pin'], revalidate_target=check,
                        limits=self.limits, backend_access=True)
                # Resume accepts only a fully verified tree. Never erase/retry a partial tree.
                self.compare_contents(fd, check)
                return {'source_index_sha256': self.reference['ref']['index_sha256']}
        if target == 'VERIFIED_MOUNT':
            with self.open_target(current) as (fd, verify, final):
                check = self.pulse_target(current, proofs, fd, verify)
                self.compare_contents(fd, check)
                if final:
                    return {'same_root': True}
                with self.preflight['pin_native_external_replacement_mount_move'](
                        self.extent, fd, revalidate_target=verify, **self.source_keywords(),
                        revalidate_move_authority=lambda: self.check_cutover(current, proofs)) as (
                            retained, move, verify_final):
                    moved = move()
                    require(moved == verify_final() or moved == {**verify_final(), 'boot_id': replacement_boot_id()},
                            'replacement native mount proof changed')
                    self.prove_disjoint(retained)
                    def check_final(_fd):
                        require(_fd == retained, 'replacement final byte proof descriptor changed')
                        verify_final()
                    self.compare_contents(retained, self.pulse_target(current, proofs, retained, check_final))
                    verify_final()
            return {'same_root': True}
        if target == 'VERIFIED_PROFILE':
            with self.open_target(current) as (fd, check, final):
                require(final, 'replacement publication must use its held final mount')
                self.compare_contents(fd, self.pulse_target(current, proofs, fd, check))
                def verify_mount():
                    check(fd)
                    self.prove_disjoint(fd)
                    self.payload['cipher_pin'](self.payload['cipher'])
                def record(phase, evidence):
                    path = self.plan_dir / (phase + '-' + self.request['attempt'] + '.json')
                    raw = replacement_bytes({'operation': self.operation, 'phase': phase, 'evidence': evidence})
                    if not os.path.lexists(path):
                        replacement_publish_exclusive(path, raw)
                    require(read_upload_config_bytes(path, 0o600, 4096) == raw,
                            'replacement publication evidence differs')
                binding = self.preflight['publish_external_replacement_authority'](
                    self.root, old_profile=self.approved['old_profile'], desired_profile=self.approved['desired_profile'],
                    old_binding=self.historic, expected_new_binding=self.expected_new, plan=self.plan,
                    expected_original_source_sha256=self.old_authority, operation=self.operation,
                    protected_paths=self.system_paths, verify_owned_cutover=lambda: self.check_cutover(current, proofs),
                    verify_final_mount=verify_mount, record_publication=record)
                require(binding == qualified_external_compose(self.config, self.lock) == self.expected_new,
                        'replacement live binding differs from the signed observed authority')
            return {'authority_sha256': binding['authority_sha256']}
        if target in ('QUARANTINED', 'START_READY'):
            with self.open_target(current) as (fd, verify, final):
                require(final, 'replacement database and container changes require the held final mount')
                verify(fd)
                self.prove_disjoint(fd)
                if target == 'START_READY':
                    evidence = {'backend_id': self.prepare_backend(current, proofs)}
                else:
                    database = self.binding['role_ids']['db']
                    replacement_applied_history(self.config, self.deps, self.compatibility, self.lock, self.upload, database)
                    sql = self.reconcile.ordinary_replacement_quarantine_sql(
                        self.source_key, self.request['attempt'], old_source=self.plan['old_source'])
                    replacement_sql(self.config, self.deps, database, b'BEGIN;\n' + sql.encode('ascii') + b'\nCOMMIT;\n')
                    evidence = {'old_access_disabled': True, 'guest_registry_rewritten': False}
                verify(fd)
                self.prove_disjoint(fd)
                self.check_cutover(current, proofs)
                return evidence
        if target == 'ACTIVATION_AUTHORIZED':
            return self.verify_before_start(current, proofs)
        raise Refusal('unknown replacement transition')

    def run(self):
        with self.stack:
            self.prove_signed()
            history = self.journal.load()
            if history is None:
                completed = self.journal.load(self.journal.archive)
                if completed is not None:
                    require(completed['history'][-1]['phase'] == 'COMPLETE'
                            and not replacement_marker_state(self.marker, self.claimant, self.operation)
                            and replacement_sha(read_upload_config_bytes(
                                self.root / EXTERNAL_PROFILE_NAME, 0o600, 16384)) == self.request['desired_profile_sha256'],
                            'replacement attempt retained incomplete or no longer active evidence')
                    self.binding = completed['binding']
                    self.expected_new = qualified_external_compose(self.config, self.lock)
                    require(self.expected_new is not None and (self.expected_new['sha256'],
                            self.expected_new['authority_sha256']) == (self.binding['new_overlay_sha256'],
                                                                     self.binding['new_authority_sha256']),
                            'completed replacement no longer names active qualified authority')
                    proofs = {item['phase']: item['proof'] for item in completed['history']}
                    self.post_activation(proofs)
                    return self.result()
                self.open_payload()
                self.journal.initialize(self.initial_binding())
                history = self.journal.load()
            else:
                self.open_payload()
                if history['history'][-1]['phase'] not in ('ACTIVE', 'COMPLETE'):
                    self.manifest = self.source_manifest()
            self.binding = history['binding']
            try:
                require(advance_replacement_cutover(self.journal, self) == 'COMPLETE',
                        'replacement completion evidence unavailable')
                self.journal.complete()
            finally:
                self.release_fences()
        return self.result()

    def result(self):
        return {'format': 'homecloud-external-replacement-v1', 'channel': self.channel,
                'project': self.project, 'manifest_sha256': self.lock['manifest_sha256'],
                'generation': self.generation, 'source_key': self.source_key, 'replaced': True,
                'external_reindex_required': True, 'guest_registry_rewritten': False}


def ordinary_external_replacement(deps, generation, source_key):
    require(type(generation) is str and REPLACEMENT_GENERATION.fullmatch(generation)
            and type(source_key) is str and REPLACEMENT_SOURCE_KEY.fullmatch(source_key),
            'replacement requires a selected verified source generation and source key')
    require(sys.platform == 'linux' and os.geteuid() == 0
            and globals().get('__homecloud_ssd_launcher_protocol__') == SSD_LAUNCHER_PROTOCOL,
            'replacement requires the permanent signed root launcher')
    caps = re.findall(r'^CapEff:\s*([0-9a-fA-F]+)$', Path('/proc/self/status').read_text(), re.MULTILINE)
    require(os.uname().machine == 'x86_64' and len(caps) == 1 and int(caps[0], 16) & (1 << 21),
            'replacement requires native Linux amd64 mount authority')
    locks, controller = None, None
    try:
        locks = acquire_operation_locks()
        verify_ssd_rollback_locks(locks)
        require(not _nfs_profile_present(CONFIG_PATH.parent / EXTERNAL_NFS_PROFILE_NAME)
                and not _nfs_profile_present(CONFIG_PATH.parent / EXTERNAL_NFS_ACTIVATION_NAME),
                'physical local source replacement does not support active NFS profiles')
        config = load_config()
        key = load_public_key()
        project, runtime_hash = verify_recovery_runtime(config, key, signed_updates=True)
        lock, signed = verify_local_deployment(config, deps, key)
        require((lock, signed) == read_installed_lock(), 'replacement must use the exact installed signed generation')
        require_bound_runtime_launcher(config, lock)
        with signed_replacement_modules(config, lock) as modules:
            controller = SignedExternalReplacement(
                config, deps, key, lock, signed, project, runtime_hash, locks, modules, generation, source_key)
            return controller.run()
    except Exception:
        # Keep release keys, container output, file names and paths out of the
        # result. The operator gets the closed last attempted journal phase.
        raise ReplacementStopped('ADMISSION' if controller is None else controller.progress) from None
    finally:
        if locks is not None:
            release_operation_locks(locks)


def main(argv=None, deps=None):
    deps = deps or Deps()
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('mode', choices=('install', 'install-ssd-test', 'archive', 'bootstrap', 'bootstrap-ssd-test', 'discover-ssd-test', 'migrate', 'resume', 'resume-ssd-test',
                                        'approve-share-policy', 'repair-launcher',
                                        'activate-external-libraries', 'activate-external-libraries-test',
                                        'activate-external-nfs-libraries', 'activate-external-nfs-libraries-test',
                                        'activate-external-nfs-append-libraries', 'activate-external-nfs-append-libraries-test',
                                        'activate-external-nfs-capture-libraries', 'activate-external-nfs-capture-libraries-test',
                                        'retire-stopped-nfs-append-writer','recover-stopped-nfs-append-writer','refresh-nas-policy','recover-nas-enrollment',
                                        'recovery-admission', 'recovery-inspect', 'recovery-export-source', 'recovery-backup', 'recovery-validate', 'recovery-restore',
                                        'recovery-replace'))
    parser.add_argument('generation', nargs='?')
    parser.add_argument('source_key', nargs='?')
    parser.add_argument('--acknowledge-access-restore', action='store_true',
                        help='explicitly acknowledge historical permissions before full manual restore')
    args = parser.parse_args(argv)

    # Full backup restore deliberately replays historical private grants and
    # ordinary public links. Warn the operator and require a separate explicit
    # acknowledgement before either restore dispatcher performs admission.
    # Stderr leaves the existing machine-readable stdout receipt unchanged.
    if args.mode == 'recovery-restore':
        print('Восстановление вернёт состояние прав и публичных ссылок на момент копии. '
              'Доступы и ссылки, отозванные после создания копии, могут снова стать действующими. '
              'После восстановления проверьте выданные права.', file=sys.stderr, flush=True)
        if not args.acknowledge_access_restore:
            print('Для подтверждения повторите команду с --acknowledge-access-restore.', file=sys.stderr, flush=True)
            raise Refusal('manual restore requires explicit access acknowledgement')
    else:
        require(not args.acknowledge_access_restore,
                'access restore acknowledgement is only valid for manual restore')

    if args.mode == 'recovery-replace':
        try:
            print(json.dumps(ordinary_external_replacement(deps, args.generation, args.source_key), sort_keys=True))
        except ReplacementStopped as error:
            sys.exit('STOP: replacement ' + error.stage)
        return
    require(args.source_key is None, 'unexpected additional operation selector')

    if args.mode == 'repair-launcher':
        repair_bound_runtime_launcher(deps, args.generation)
        return

    if args.mode == 'approve-share-policy':
        approve_share_policy_migration(deps, args.generation)
        return

    if args.mode == 'migrate':
        require(args.generation is not None, 'migration requires a verified bundle directory')
        migrate_legacy_bundle(deps, args.generation)
        return

    if args.mode == 'recovery-export-source':
        print(json.dumps(ordinary_source_export(deps,args.generation),sort_keys=True))
        return

    if args.mode == 'recovery-inspect':
        print(json.dumps(ordinary_archive_inspection(deps,args.generation),sort_keys=True))
        return

    if args.mode == 'recovery-backup' and signed_ssd_lifecycle_channel() is not None:
        print(json.dumps(ordinary_application_backup(deps,args.generation),sort_keys=True))
        return

    if args.mode == 'recovery-validate' and signed_ssd_lifecycle_channel() is not None:
        print(json.dumps(ordinary_archive_validation(deps,args.generation),sort_keys=True))
        return

    if args.mode == 'recovery-restore' and signed_ssd_lifecycle_channel() is not None:
        print(json.dumps(ordinary_application_restore(deps,args.generation),sort_keys=True))
        return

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

    if args.mode in ('retire-stopped-nfs-append-writer','recover-stopped-nfs-append-writer'):
        require(args.generation is None,'unexpected writer retirement selector')
        return recover_stopped_nfs_append_writer(deps,restart=args.mode.startswith('recover-'))
    if args.mode in ('activate-external-nfs-capture-libraries','activate-external-nfs-capture-libraries-test'):
        require(args.generation is None,'unexpected NFS capture enrollment selector')
        return activate_external_nfs_capture_libraries(deps,**({'channel':'test'} if args.mode.endswith('-test') else {}))
    if args.mode in ('activate-external-nfs-append-libraries','activate-external-nfs-append-libraries-test'):
        require(args.generation is None,'unexpected NFS append enrollment selector')
        return activate_external_nfs_append_libraries(deps,**({'channel':'test'} if args.mode.endswith('-test') else {}))
    if args.mode == 'activate-external-nfs-libraries':
        return activate_external_nfs_libraries(deps)
    if args.mode == 'activate-external-nfs-libraries-test':
        return activate_external_nfs_libraries(deps, channel='test')
    if args.mode == 'activate-external-libraries':
        return activate_external_libraries(deps)
    if args.mode == 'activate-external-libraries-test':
        return activate_external_libraries(deps, channel='test')
    if args.mode == 'recover-nas-enrollment':
        return recover_nas_enrollment(deps)
    if args.mode == 'refresh-nas-policy':
        return refresh_nas_policy_status(deps)
    if args.mode == 'install':
        channel = signed_ssd_lifecycle_channel()
        if channel is not None and not os.path.lexists(checkpoint_intent()):
            install_ssd(deps, channel=channel)
        else:
            install(deps)
    elif args.mode == 'install-ssd-test':
        install_ssd(deps, channel='test')
    elif args.mode in ('bootstrap', 'bootstrap-ssd-test'):
        channel = 'test' if args.mode == 'bootstrap-ssd-test' else signed_ssd_lifecycle_channel()
        bootstrap(deps, **({'ssd_channel': channel} if channel is not None else {}))
    elif args.mode == 'discover-ssd-test':
        refresh_release_candidate(deps, ssd_channel='test')
    elif args.mode == 'recovery-admission':
        result = recovery_admission(deps)
        print(json.dumps(result, sort_keys=True))
        print('RECOVERY_IDENTITY_PREFLIGHT_PASS')
    elif args.mode == 'resume-ssd-test':
        resume_ssd(deps, channel='test')
    elif args.mode == 'resume':
        channel = signed_ssd_lifecycle_channel()
        if channel is not None:
            # SSD resume also recognizes its own exact archived pre-capture
            # terminal after an interrupted public-edge reopen.
            return resume_ssd(deps, channel=channel)
        require(os.geteuid() == 0, 'requires root')
        if not os.path.lexists(checkpoint_intent()):
            assert_upload_lifecycle_off()
        config = load_config()
        descriptors = acquire_operation_locks()
        try:
            if dispatch_bound_ssd_recovery(config, deps, descriptors, resume=True):
                return
            assert_upload_lifecycle_off()
            if recover_checkpoint(
                config, deps, descriptors, resume=True
            ):
                return

            entry = read_bundle_journal()

            if entry is None and not journal_exists():
                assert_no_foreign_operation()

                receipt = BASE_DIR / 'status' / 'current.json'

                if receipt.exists():
                    status = read_json_root(
                        receipt, 0o640, GID, 4096,
                    )

                    if (
                        status.get('status') == 'STOP'
                        and status.get('phase') == 'ROLLBACK'
                        and status.get('reasonCode') == 'BACKUP_FAILED'
                    ):
                        print('CHECKPOINT_ALREADY_RECOVERED')
                        return

            require(entry is not None, 'no signed bundle cutover to resume')
            assert_no_foreign_operation()
            publish_status(entry['candidate'], 'RUNNING', 'RECOVER', deps)
            recover_bundle(config, deps)
        finally:
            release_operation_locks(descriptors)
    else:
        channel = signed_ssd_lifecycle_channel()
        options = {'ssd_channel': channel} if channel is not None else {}
        archive(deps, **options)
        try:
            refresh_release_candidate(deps, **options)
        except Exception:
            print('UPDATE_CHECK_UNAVAILABLE', file=sys.stderr)



def select_signed_worker():
    """Select authenticated code under both operation locks, including SSD recovery."""
    config = load_config()
    intent, intent_raw = (None, None)
    if os.path.lexists(checkpoint_intent()):
        intent, intent_raw = read_checkpoint_intent()
    ssd = intent is not None and 'upload_contract' in intent
    active_config = config
    terminal_raw = None
    retired_raw = None
    entry = read_bundle_journal(ssd_recovery=True, dispatch_only=True) if ssd else read_bundle_journal()
    if ssd:
        terminal = ssd_terminal_receipt_path(intent)
        retired_path = ssd_retired_journal_path(intent)
        if os.path.lexists(terminal):
            verify_deployment_parents(terminal)
            terminal_raw = read_upload_config_bytes(terminal, 0o600, 16384)
            trust = json.loads(terminal_raw, object_pairs_hook=unique_upload_json)
            if entry is None:
                verify_deployment_parents(retired_path)
                retired_raw = read_upload_config_bytes(retired_path, 0o600, 16384)
                entry = json.loads(retired_raw, object_pairs_hook=unique_upload_json)
                ssd_rollback_entry_keys(entry, published=True, recovery=True, dispatch_only=True)
            else:
                require(not os.path.lexists(retired_path), 'SSD launcher journal retirement ambiguous')
            require(entry['step'] == 'COMPLETE' and type(trust) is dict
                    and trust.get('format') == 'homecloud-ssd-terminal-v1'
                    and trust.get('entry') == entry and trust.get('upload_contract') == intent['upload_contract'],
                    'SSD launcher terminal authority mismatch')
        else:
            require(not os.path.lexists(retired_path), 'SSD launcher retired journal lacks a terminal receipt')

    expected = None
    if ssd:
        expected = intent['previous']
        if entry is not None:
            require(entry['candidate'] == intent['candidate']
                    and entry['previous'] == expected,
                    'SSD launcher journal differs from checkpoint intent')
            root = Path(config['compose_project_dir'])
            stage = root.parent / '.homecloud-updater' / entry['candidate']
            verify_deployment_parents(stage)
            verify_deployment_directory(stage, evidence=True)
            require(stage.resolve(strict=True) == stage,
                    'noncanonical SSD launcher stage')
            layout, previous, _ = ssd_rollback_layout(root, stage)
            if entry['step'] not in ('DEPLOY', 'ROLLBACK_DEPLOY'):
                require(layout == 'CANDIDATE_ACTIVE',
                        'SSD launcher post-database layout mismatch')
            config = dict(config, compose_project_dir=str(previous))
    elif entry is not None:
        expected = entry['previous']
        previous = update_work_dir(config) / entry['candidate'] / 'previous'
        if previous.exists():
            config = dict(config, compose_project_dir=str(previous))

    key = load_public_key()
    deployment, signed_payload = verify_local_deployment(config, Deps(), key)
    identity = deployment['manifest_sha256']
    if expected is not None:
        require(identity == expected,
                'transaction recovery worker does not match previous release')

    if ssd:
        # A previous-generation worker is the recovery authority until the
        # transaction is durably retired. Never execute an unsigned fallback.
        installed = read_installed_lock()
        allowed = ((deployment, signed_payload),)
        if terminal_raw is not None:
            candidate, candidate_payload = verify_local_deployment(active_config, Deps(), key)
            require(candidate['manifest_sha256'] == intent['candidate']
                    and trust.get('candidate_payload_sha256') == hashlib.sha256(candidate_payload).hexdigest(),
                    'SSD launcher terminal candidate differs from the signed active deployment')
            allowed = ((candidate, candidate_payload),) if retired_raw is not None else allowed + ((candidate, candidate_payload),)
        require(installed in allowed, 'SSD launcher installed authority mismatch')
        require(all(path in deployment['source_files'] for path in UPGRADE_PATHS),
                'SSD recovery requires signed worker generation')

    if not all(path in deployment['source_files'] for path in UPGRADE_PATHS):
        return (identity, None), None, None

    relative = 'deploy/user/update-worker.py'
    path = Path(config['compose_project_dir']) / relative
    payload = read_deployment_file(path, 0o644)
    digest = hashlib.sha256(payload).hexdigest()
    require(digest == deployment['source_files'][relative],
            'active worker bytes changed')

    if ssd:
        journal = read_bundle_journal(ssd_recovery=True, dispatch_only=True)
        require(read_checkpoint_intent() == (intent, intent_raw)
                and read_installed_lock() == installed,
                'SSD launcher authority changed during selection')
        if retired_raw is not None:
            require(journal is None and read_upload_config_bytes(retired_path, 0o600, 16384) == retired_raw,
                    'SSD launcher retired journal changed')
        else:
            require(journal == entry and not os.path.lexists(retired_path),
                    'SSD launcher journal changed')
        if terminal_raw is not None:
            require(read_upload_config_bytes(terminal, 0o600, 16384) == terminal_raw
                    and verify_local_deployment(active_config, Deps(), key) == (candidate, candidate_payload),
                    'SSD launcher terminal candidate changed')
        else:
            require(not os.path.lexists(terminal), 'SSD launcher terminal receipt appeared during selection')
    return (identity, digest), path, payload


def guarded_worker_locks(generation, acquire, release):
    """Reject stale worker code before it can mutate state."""

    def guarded():
        descriptors = acquire()

        try:
            current, _, _ = select_signed_worker()

            require(
                current == generation,
                'signed worker generation changed; retry operation',
            )

        except BaseException:
            release(descriptors)
            raise

        return descriptors

    return guarded


def dispatch_signed_worker(argv):
    """The stable launcher binds every operation to its generation."""
    if Path(__file__) != WORKER_PATH:
        return False

    install_mode = list(argv) in (['install'], ['install-ssd-test'])

    descriptors = (
        wait_for_install_locks(acquire_operation_locks)
        if install_mode else acquire_operation_locks()
    )

    try:
        generation, path, payload = select_signed_worker()
    finally:
        release_operation_locks(descriptors)

    if path is None:
        module = globals()
    else:
        module = {
            '__file__': str(path),
            '__name__': 'homecloud_active_worker',
            '__homecloud_launcher_protocol__':
                BOUND_LAUNCHER_PROTOCOL,
            '__homecloud_ssd_launcher_protocol__':
                SSD_LAUNCHER_PROTOCOL,
        }

        exec(
            compile(payload, str(path), 'exec'),
            module,
        )

    acquire = module['acquire_operation_locks']

    def acquire_for_operation():
        if install_mode:
            return wait_for_install_locks(acquire)
        return acquire()

    module['acquire_operation_locks'] = guarded_worker_locks(
        generation,
        acquire_for_operation,
        module['release_operation_locks'],
    )

    try:
        module['main'](argv)
    finally:
        module['acquire_operation_locks'] = acquire

    return True


if __name__ == '__main__':
    try:
        if sys.argv[1:2] == ['repair-launcher']:
            # Repair must not dispatch into an incompatible historical worker.
            main()
        elif not dispatch_signed_worker(sys.argv[1:]):
            main()
    except RecoveryRequired:
        sys.exit('STOP: update needs manual operator review')
    except Exception:
        sys.exit('STOP: user update worker refused; see status receipt')
