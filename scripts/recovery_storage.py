#!/usr/bin/env python3
"""Resolve existing backend storage identity; never guess or create a volume.

Named volumes are inherited from a pinned existing backend container. Binds use
--mount (Docker fails if the source disappears) and require a locally visible
source directory. Each helper run re-resolves identity immediately before use.
"""
from contextlib import ExitStack, contextmanager
import errno
import fcntl
import hashlib
import importlib.util
import json
import os
import stat
from pathlib import Path, PurePosixPath
import re
import shlex
import subprocess
import sys
import time
from recovery_config import (
    SHARE_POLICY_KEYS,
    SHARE_POLICY_LABEL,
    check_share_policy_restore,
    compose_command,
    docker_command,
    load_config,
    read_manual_ssd_recovery_intent,
    share_policy_values,
    validate_share_policy,
    validate_share_policy_snapshot,
    verified_user_recovery_root,
)

class StorageError(ValueError):
    pass

MAX_POLICY_METADATA = 256 * 1024

def query(args, json_result=False):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        raise StorageError('Docker storage inspection unavailable') from None
    if result.returncode:
        raise StorageError('Docker storage inspection failed')
    if json_result:
        try:
            return json.loads(result.stdout)
        except (ValueError, TypeError):
            raise StorageError('Docker storage inspection returned invalid JSON') from None
    return result.stdout.strip()

def only(items, what):
    if not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict):
        raise StorageError('expected exactly one ' + what)
    return items[0]

def clean_path(path):
    if not isinstance(path, str) or not path.startswith('/') or path == '/' or '\\' in path or any(c in path for c in '\x00\n\r,:') or str(PurePosixPath(path)) != path or '..' in path.split('/'):
        raise StorageError('invalid storage mount path')
    return path

def backend_share_policy(service, container_config, image_config, *, environment=None):
    """Prove source, rendered defaults and installed environment agree."""
    source = share_policy_values(os.environ if environment is None else environment)
    environment = service.get('environment') or {}
    if not isinstance(environment, dict):
        raise StorageError('invalid Compose environment for share policy')
    declared = {key: value for key, value in share_policy_values(environment).items() if value is not None}

    entries = container_config.get('Env')
    if type(entries) is not list:
        raise StorageError('invalid installed environment for share policy')

    installed = {}
    seen = set()

    for entry in entries:
        if type(entry) is not str:
            raise StorageError('invalid installed environment for share policy')

        key, separator, value = entry.partition('=')

        if key not in SHARE_POLICY_KEYS:
            continue

        if key in seen:
            raise StorageError('ambiguous installed share policy')
        seen.add(key)

        # Match Docker Config.Env semantics and the update worker.
        # Bare keys are unset; explicit empty values are not.
        if separator:
            installed[key] = value

    if source != declared or source != installed:
        raise StorageError('source, Compose and installed share policy differ')

    labels = image_config.get('Labels') or {}
    if not isinstance(labels, dict):
        raise StorageError('invalid backend image capabilities')
    capability = labels.get(SHARE_POLICY_LABEL)
    if capability not in (None, '1'):
        raise StorageError('unsupported backend share policy capability')
    return validate_share_policy_snapshot({
        'version': 1 if capability else 0,
        'configuration': installed,
    })


def verify_restore_share_policy(path, expected_digest, snapshot):
    """Revalidate the same hashed metadata against the installed target."""
    checked_storage(snapshot)
    with path.open('rb') as stream:
        raw = stream.read(MAX_POLICY_METADATA + 1)
    if len(raw) > MAX_POLICY_METADATA or hashlib.sha256(raw).hexdigest() != expected_digest:
        raise StorageError('backup share policy metadata changed')

    def unique_keys(pairs):
        values = {}
        for key, value in pairs:
            if key in values:
                raise StorageError('duplicate backup metadata key')
            values[key] = value
        return values

    check_share_policy_restore(json.loads(raw, object_pairs_hook=unique_keys), snapshot['share_policy'])


def resolve_storage():
    target = clean_path(os.environ.get('STORAGE_PATH', '/storage'))
    project = os.environ.get('COMPOSE_PROJECT_NAME')
    if not project:
        raise StorageError('COMPOSE_PROJECT_NAME is required')
    config = query([*compose_command(), 'config', '--format', 'json'], True)
    if not isinstance(config, dict) or config.get('name') != project:
        raise StorageError('Compose project identity mismatch')
    backend_service = config.get('services', {}).get('backend', {})
    declared = only([m for m in backend_service.get('volumes', []) if isinstance(m, dict) and m.get('target') == target], 'declared backend storage mount')
    mount_type = declared.get('type')
    if mount_type not in ('bind', 'volume') or not declared.get('source') or declared.get('read_only', False):
        raise StorageError('backend storage must be an explicit writable bind or named volume')
    # Nested mount shadows make the selected root insufficient for an archive.
    for other in backend_service.get('volumes', []):
        if isinstance(other, dict) and str(other.get('target', '')).startswith(target + '/'):
            raise StorageError('nested storage mounts are unsupported')
    ids = query([*compose_command(), 'ps', '--all', '-q', 'backend']).splitlines()
    if len(ids) != 1 or not re.fullmatch(r'[0-9a-f]{12,64}', ids[0]):
        raise StorageError('exactly one existing backend container is required')
    container = only(query([*docker_command(), 'inspect', ids[0]], True), 'backend container')
    cid = container.get('Id', '')
    labels = container.get('Config', {}).get('Labels') or {}
    if not re.fullmatch(r'[0-9a-f]{64}', cid) or not cid.startswith(ids[0]) or labels.get('com.docker.compose.project') != project or labels.get('com.docker.compose.service') != 'backend' or labels.get('com.docker.compose.oneoff', '').lower() != 'false':
        raise StorageError('backend container identity mismatch')
    hashes = query([*compose_command(), 'config', '--hash', 'backend']).split()
    if len(hashes) != 2 or hashes[0] != 'backend' or not hashes[1] or labels.get('com.docker.compose.config-hash') != hashes[1]:
        raise StorageError('backend container does not match current Compose configuration')
    backend_image = backend_service.get('image')
    if not backend_image:
        raise StorageError('explicit local backend image is required')
    image_info = only(query([*docker_command(), 'image', 'inspect', backend_image], True), 'configured local backend image')
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', container.get('Image', '')) or image_info.get('Id') != container['Image']:
        raise StorageError('configured backend image differs from pinned container image')
    mount = only([m for m in container.get('Mounts' , []) if isinstance(m, dict) and m.get('Destination') == target], 'actual backend storage mount')
    if any(str(m.get('Destination', '')).startswith(target + '/') for m in container.get('Mounts', [])):
        raise StorageError('actual nested storage mounts are unsupported')
    if mount.get('Type') != mount_type or mount.get('RW') is not True:
        raise StorageError('actual storage mount type/access mismatch')
    result = {'container_id': cid, 'image_id': container['Image'], 'project': project, 'config_hash': hashes[1], 'target': target, 'type': mount_type, 'source': mount.get('Source'), 'name': '', 'declared': declared}
    if 'preview-worker' in config.get('services', {}):
        result['preview_worker'] = True
    result['share_policy'] = backend_share_policy(
        backend_service, container['Config'], image_info.get('Config') or {},
    )
    override = os.environ.get('STORAGE_VOLUME', '')
    if mount_type == 'volume':
        info = config.get('volumes', {}).get(declared['source'])
        if not isinstance(info, dict) or not info.get('name'):
            raise StorageError('resolved Compose volume name is required')
        name = info['name']
        if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', name) or mount.get('Name') != name or (override and override != name):
            raise StorageError('actual storage volume identity mismatch')
        volume = only(query([*docker_command(), 'volume', 'inspect', name], True), 'existing storage volume')
        if volume.get('Name') != name or not volume.get('Mountpoint') or volume.get('Mountpoint') != mount.get('Source') or volume.get('Driver') != mount.get('Driver'):
            raise StorageError('storage volume inspection identity mismatch')
        result.update(name=name, volume=volume)
    else:
        source = clean_path(declared['source'])
        if override or mount.get('Source') != source:
            raise StorageError('actual storage bind identity mismatch')
        try:
            path = Path(source)
            if path.is_symlink() or not path.is_dir() or str(path.resolve()) != source:
                raise StorageError('bind storage must be an existing canonical local directory')
            info = path.stat()
        except OSError:
            raise StorageError('bind storage source unavailable locally') from None
        result['bind_identity'] = [info.st_dev, info.st_ino]
    return result

def upload_host_path(path):
    return Path('/proc/1/root') / path.relative_to('/')


def upload_mount_device(disk, expected_device):
    source = Path(disk['mount_source'])
    uuid = Path('/dev/disk/by-uuid') / disk['uuid']
    for node in (source, upload_host_path(source)):
        info = node.lstat()
        if not stat.S_ISBLK(info.st_mode) or info.st_rdev != expected_device:
            raise StorageError('SSD block device identity mismatch')
    for node in (uuid, upload_host_path(uuid)):
        info = node.stat()
        if not node.is_symlink() or not stat.S_ISBLK(info.st_mode) or info.st_rdev != expected_device:
            raise StorageError('SSD UUID device identity mismatch')


def upload_host_probe(*args):
    # The signed preflight calls only these host readers in its SSD check.
    if not args or args[0] not in ('findmnt', 'lsblk'):
        raise StorageError('unexpected SSD physical probe')
    result = subprocess.run(
        ['/usr/bin/' + args[0], *args[1:]], capture_output=True,
        text=True, timeout=45, check=False,
        env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'},
    )
    if result.returncode:
        raise StorageError('SSD physical probe failed')
    return result.stdout.strip()


def qualify_upload_physical(inventory, preflight):
    """Read-only host evidence. Pins are held during each inspection only."""
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise StorageError('SSD physical qualification requires root Linux')
    try:
        disk = inventory['upload']
        root = Path(clean_path(disk['mount']))
        data = Path(clean_path(disk['data']))
        if data != root / 'homecloud-upload':
            raise StorageError('unexpected SSD workspace path')
        # Validate canonical device and UUID syntax before using paths.
        if (not re.fullmatch(r'/dev/[A-Za-z0-9_-]+', disk['mount_source'])
                or not re.fullmatch(r'[A-Za-z0-9-]+', disk['uuid'])):
            raise StorageError('invalid SSD device or UUID')
        marker = data / '.homecloud-storage-identity'
        expected = preflight['UPLOAD_MARKER']
        if type(expected) is not bytes or not 0 < len(expected) <= 4096:
            raise StorageError('invalid signed SSD marker contract')

        def metadata(info, *, marker_file=False):
            identity = (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid)
            if marker_file:
                identity += (info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
            return identity

        with ExitStack() as stack:
            def pin(path, flags, **kwargs):
                fd = os.open(path, flags | os.O_NOFOLLOW | os.O_CLOEXEC, **kwargs)
                stack.callback(os.close, fd)
                return fd

            root_fd = pin(root, os.O_RDONLY | os.O_DIRECTORY)
            data_fd = pin(data.name, os.O_RDONLY | os.O_DIRECTORY, dir_fd=root_fd)
            marker_fd = pin(marker.name, os.O_RDONLY | os.O_NONBLOCK, dir_fd=data_fd)
            initial = [os.fstat(fd) for fd in (root_fd, data_fd, marker_fd)]
            r, d, m = initial
            if (not stat.S_ISDIR(r.st_mode) or r.st_uid != 0 or r.st_mode & 0o022
                    or not stat.S_ISDIR(d.st_mode)
                    or (d.st_uid, d.st_gid, stat.S_IMODE(d.st_mode)) != (1001, 65533, 0o700)
                    or not stat.S_ISREG(m.st_mode) or m.st_nlink != 1
                    or (m.st_uid, m.st_gid, stat.S_IMODE(m.st_mode)) != (1001, 65533, 0o600)
                    or m.st_size != len(expected) or not r.st_dev == d.st_dev == m.st_dev):
                raise StorageError('unsafe SSD workspace or marker identity')

            def recheck():
                for i, (path, fd) in enumerate(zip((root, data, marker), (root_fd, data_fd, marker_fd))):
                    if path.resolve(strict=True) != path:
                        raise StorageError('noncanonical SSD workspace path')
                    key = lambda info: metadata(info, marker_file=i == 2)
                    if not (key(initial[i]) == key(os.fstat(fd)) == key(path.lstat())
                            == key(upload_host_path(path).lstat())):
                        raise StorageError('SSD workspace changed or differs from host namespace')
                upload_mount_device(disk, r.st_dev)
                if os.pread(marker_fd, len(expected) + 1, 0) != expected:
                    raise StorageError('SSD marker content mismatch')

            recheck()
            # Reuse signed host checks: serial, ROTA, UUID, capacity, distinct
            # filesystems, full mount root, no duplicate/nested mounts, marker.
            preflight['check_prepared_upload'](inventory)
            recheck()
            return {
                'uuid': disk['uuid'], 'mount_source': disk['mount_source'],
                'filesystem_type': disk['filesystem_type'],
                'mount_identity': [r.st_dev, r.st_ino],
                'workspace_identity': [d.st_dev, d.st_ino],
                'marker_identity': [m.st_dev, m.st_ino],
                'marker_sha256': hashlib.sha256(expected).hexdigest(),
            }
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        if isinstance(error, StorageError):
            raise
        raise StorageError('SSD physical evidence refused') from None


def checked_storage(snapshot):
    if not isinstance(snapshot, dict) or resolve_storage() != snapshot:
        raise StorageError('backend storage identity changed after preflight')
    return snapshot

def storage_command(snapshot, mode, image, command, options=()):
    checked_storage(snapshot)
    if mode not in ('ro', 'rw') or not image or not command:
        raise StorageError('invalid storage helper invocation')
    if any(option not in ('--user', 'root', '-i', '--entrypoint', 'sh') for option in options):
        raise StorageError('unsupported storage helper option')
    # Pin an existing local helper image. Extra VOLUME declarations create
    # anonymous disks even when the selected storage itself is inherited.
    helper = only(query([*docker_command(), 'image', 'inspect', image], True), 'local helper image')
    image_id = helper.get('Id', '')
    declared_volumes = helper.get('Config', {}).get('Volumes') or {}
    if image_id != snapshot['image_id'] or not re.fullmatch(r'sha256:[0-9a-f]{64}', image_id) or not isinstance(declared_volumes, dict) or not set(declared_volumes).issubset({snapshot['target']}):
        raise StorageError('helper image identity or unmounted VOLUME declaration rejected')
    if snapshot['type'] == 'volume':
        mount = ['--volumes-from', snapshot['container_id'] + ':' + mode]
    else:
        spec = 'type=bind,src=' + snapshot['source'] + ',dst=' + snapshot['target']
        if mode == 'ro':
            spec += ',readonly'
        mount = ['--mount', spec]
    # Helpers stream archive/data bytes to the caller; persisting the same
    # stdout as JSON logs can fill the host filesystem before capture completes.
    return [*docker_command(), 'run', '--rm', '--network', 'none', '--pull=never', '--log-driver=none', *options, *mount, image_id, *command]



# Backup requires the same storage identity and durable
# maintenance admission used by the application writer fence.
BACKUP_STORAGE_UID = 1001
BACKUP_STATE_UID = 0
BACKUP_STATE_GID = 0

TEST_MAINTENANCE_ROOT = (
    Path(__file__).resolve().parent.parent
    / ".runtime" / "maintenance"
)
RELEASE_MAINTENANCE_ROOT = Path("/etc/homecloud/maintenance")

# Qualified TEST checkout: this root is fixed when the stand is
# provisioned and the installer refuses to run from any other path,
# so it anchors TEST channel identity better than a Compose project
# name, which stays host-local (for example homecloud-e2e-120).
TEST_PROJECT_ROOT = Path("/home/hs/homecloud-test")


def test_channel(project, checkout=None):
    """TEST channel identity comes from provisioned host state.

    The checkout root is recorded at provisioning time; the historical
    project name remains only as a legacy fallback for direct and
    fixture invocations that do not run from the qualified checkout.
    """
    root = (
        Path(__file__).resolve().parent.parent
        if checkout is None
        else Path(checkout)
    )
    if os.environ.get("HOMECLOUD_CONFIG_MODE") == "user-recovery-v1":
        admitted_root = verified_user_recovery_root()

        backup_require(
            (root == admitted_root or str(root) == os.environ.get('HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT'))
            and project == os.environ.get("HOMECLOUD_RECOVERY_PROJECT"),
            "User recovery channel identity mismatch",
        )
        return False

    return project == "homecloud-test" or root == TEST_PROJECT_ROOT


MAINTENANCE_MARKER = "maintenance.inhibit"
MAINTENANCE_PAYLOAD = b"homecloud-maintenance-v1\n"


def backup_require(ok, message):
    if not ok:
        raise StorageError(message)


def backup_local_daemon():
    """Host inode fencing is valid only for the local Linux daemon."""
    backup_require(
        sys.platform == "linux" and os.geteuid() == 0,
        "Backup fence requires a root Linux host",
    )

    if verified_user_recovery_root() is not None:
        # All subsequent Docker calls use the fixed local
        # endpoint and a fresh process environment.
        return

    context = os.environ.get("DOCKER_CONTEXT", "")
    host = os.environ.get("DOCKER_HOST", "")

    backup_require(
        context in ("", "default"),
        "Non-default Docker context is not qualified",
    )

    backup_require(
        not host or host == "unix:///var/run/docker.sock",
        "Backup requires the qualified local Docker socket",
    )

    if not host or context == "default":
        host = query([
            *docker_command(), "context", "inspect",
            "--format", "{{.Endpoints.docker.Host}}",
        ])

    backup_require(
        host == "unix:///var/run/docker.sock",
        "Backup requires the qualified local Docker socket",
    )


def inode_identity(info):
    return (info.st_dev, info.st_ino)


def qualified_state_path(path):
    """The maintenance root and all ancestors are trusted host paths."""
    backup_require(
        path.is_absolute()
        and str(path.resolve(strict=True)) == str(path),
        "Noncanonical maintenance path",
    )

    for ancestor in (path, *path.parents):
        info = ancestor.lstat()
        backup_require(
            stat.S_ISDIR(info.st_mode)
            and info.st_uid == 0
            and not (info.st_mode & 0o022),
            "Untrusted maintenance directory ancestry",
        )


def verify_backup_inhibitor(
    snapshot, backend, *, expected_identity=None, clear=False
):
    project = snapshot["project"]

    root = (
        TEST_MAINTENANCE_ROOT
        if test_channel(project)
        else RELEASE_MAINTENANCE_ROOT
    )

    qualified_state_path(root)

    mounts = backend.get("Mounts", [])

    marker_mounts = [
        mount for mount in mounts
        if mount.get("Destination") ==
        "/run/homecloud/maintenance"
    ]

    mount = only(
        marker_mounts, "backend maintenance mount"
    )

    backup_require(
        mount.get("Type") == "bind"
        and mount.get("Source") == str(root)
        and mount.get("RW") is False,
        "Backend maintenance mount is not qualified",
    )

    before = root.lstat()

    backup_require(
        stat.S_ISDIR(before.st_mode)
        and before.st_uid == BACKUP_STATE_UID
        and before.st_gid == BACKUP_STATE_GID
        and stat.S_IMODE(before.st_mode) == 0o711,
        "Unsafe maintenance state directory",
    )

    directory = os.open(
        root,
        os.O_RDONLY | os.O_DIRECTORY
        | os.O_NOFOLLOW | os.O_CLOEXEC,
    )

    try:
        actual = os.fstat(directory)

        backup_require(
            inode_identity(actual) == inode_identity(before)
            and actual.st_uid == BACKUP_STATE_UID
            and actual.st_gid == BACKUP_STATE_GID
            and stat.S_IMODE(actual.st_mode) == 0o711,
            "Maintenance directory identity changed",
        )

        marker = os.open(
            MAINTENANCE_MARKER,
            os.O_RDONLY | os.O_NOFOLLOW
            | os.O_NONBLOCK | os.O_CLOEXEC,
            dir_fd=directory,
        )

        try:
            info = os.fstat(marker)

            backup_require(
                stat.S_ISREG(info.st_mode)
                and info.st_uid == BACKUP_STATE_UID
                and info.st_gid == BACKUP_STATE_GID
                and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o600,
                "Invalid maintenance inhibitor identity",
            )

            payload = os.read(
                marker, len(MAINTENANCE_PAYLOAD) + 1
            )

            backup_require(
                payload == MAINTENANCE_PAYLOAD,
                "Invalid maintenance inhibitor payload",
            )

            visible = os.stat(
                MAINTENANCE_MARKER,
                dir_fd=directory,
                follow_symlinks=False,
            )

            backup_require(
                inode_identity(visible) ==
                inode_identity(info),
                "Maintenance inhibitor identity changed",
            )

            if expected_identity is not None:
                backup_require(
                    list(inode_identity(info)) == expected_identity,
                    "Maintenance marker belongs to another operation",
                )

            if clear:
                backup_require(expected_identity is not None,
                               "Maintenance marker identity required for clear")
                # The caller has already verified the backup,
                # journal, stopped writers and both kernel locks.
                os.unlink(
                    MAINTENANCE_MARKER,
                    dir_fd=directory,
                )
                os.fsync(directory)
        finally:
            os.close(marker)
    finally:
        os.close(directory)


# Only recognized local/kernel filesystems may be traversed during an NFS
# reference-only recovery. In particular nfs4 bind aliases and automounters
# can block on remote metadata even before a directory is opened.
REFERENCE_LOCAL_FILESYSTEMS = frozenset((
    'ext2','ext3','ext4','xfs','btrfs','zfs','f2fs','overlay','tmpfs','devtmpfs',
    'ramfs','squashfs','proc','sysfs','devpts','cgroup','cgroup2','securityfs',
    'debugfs','tracefs','pstore','mqueue','hugetlbfs','nsfs','efivarfs','configfs',
))


def reference_mountinfo():
    try:
        with open('/proc/self/mountinfo','rb') as stream:
            return stream.read(256 * 1024 + 1).decode('utf-8','surrogateescape')
    except OSError:
        raise StorageError('NFS reference mount inventory unavailable') from None


def reference_blocked_mounts(inventory):
    """Parse only the local kernel table. Never inspect a mounted object."""
    from restore_storage import mount_path

    try:
        if type(inventory) is not str or not 1 <= len(inventory.encode('utf-8','surrogateescape')) <= 256 * 1024:
            raise ValueError()
        ids = set()
        roots = set()
        blocked = set()
        for line in inventory.splitlines():
            left, right = line.split(' - ',1)
            fields, fs = left.split(' '),right.split(' ')
            if (len(fields) < 6 or len(fs) != 3 or not all(fields) or not all(fs)
                    or not re.fullmatch(r'[1-9][0-9]*',fields[0]) or fields[0] in ids
                    or not re.fullmatch(r'(?:0|[1-9][0-9]*)',fields[1])
                    or not re.fullmatch(r'[0-9]+:[0-9]+',fields[2])
                    or not re.fullmatch(r'[A-Za-z0-9_.+-]+',fs[0])):
                raise ValueError()
            ids.add(fields[0])
            for index, encoded in enumerate(fields[3:5]):
                if re.search(r'\\(?!040|011|012|134)',encoded):
                    raise ValueError()
                # Docker bind-mounts Linux network namespace descriptors. An
                # nsfs root is the kernel pseudo-name net:[inode], not a path.
                # This exception applies only to the root field, never to the
                # mount point or another filesystem (especially NFS/autofs).
                if (index == 0 and fs[0] == 'nsfs'
                        and re.fullmatch(r'net:\[[1-9][0-9]{0,19}\]', encoded)):
                    continue
                value = mount_path(encoded)
                if (not value.startswith('/') or str(PurePosixPath(value)) != value
                        or '..' in PurePosixPath(value).parts or '\x00' in value):
                    raise ValueError()
            point = Path(mount_path(fields[4]))
            if point == Path('/'):
                roots.add(point)
            if fs[0] not in REFERENCE_LOCAL_FILESYSTEMS:
                blocked.add(point)
        if not roots:
            raise ValueError()
        return frozenset(blocked)
    except (ValueError,TypeError,UnicodeError):
        raise StorageError('NFS reference mount inventory refused') from None


def reference_require_local(path, blocked):
    backup_require(not any(path == mount or mount in path.parents for mount in blocked),
                   'Nonlocal filesystem refused during NFS reference recovery')


def reference_safe_writer_path(source, wrappers):
    """Resolve local aliases without descending into a protected NFS wrapper.

    A read-only reference needs no remote writer fence or device identity.
    Check a symlink target lexically before touching the next component.
    """
    def overlaps(path):
        return any(path == wrapper or path in wrapper.parents or wrapper in path.parents
                   for wrapper in wrappers)

    path = Path(clean_path(source))
    blocked = reference_blocked_mounts(reference_mountinfo())
    for _ in range(41):
        backup_require(path.is_absolute() and not overlaps(path),
                       'Writable container overlaps NFS reference wrapper')
        current = Path('/')
        parts = path.parts[1:]
        for index, part in enumerate(parts):
            if part == '..':
                current = current.parent
                continue
            current = current / part
            backup_require(not any(current == wrapper or wrapper in current.parents for wrapper in wrappers),
                           'Writable container overlaps NFS reference wrapper')
            reference_require_local(current,blocked)
            if stat.S_ISLNK(current.lstat().st_mode):
                link = Path(os.readlink(current))
                destination = link if link.is_absolute() else current.parent / link
                path = destination.joinpath(*parts[index+1:])
                break
        else:
            backup_require(not overlaps(current),'Writable container overlaps NFS reference wrapper')
            reference_require_local(current,reference_blocked_mounts(reference_mountinfo()))
            return current
    raise StorageError('Writable container source alias depth exceeded')


def verify_backup_writers(snapshot, *, upload_root=None, external_roots=(), reference_external_roots=()):
    from recovery_config import checked_ordinary_reference_scope,ORDINARY_APPEND_GENERATION
    inherited_wrappers = checked_ordinary_reference_scope()
    if not inherited_wrappers and ORDINARY_APPEND_GENERATION in os.environ and 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' in os.environ:
        from recovery_config import qualify_user_upload_recovery_config,verify_checkpoint_append_retired
        plan=qualify_user_upload_recovery_config(os.environ)
        verify_checkpoint_append_retired(os.environ,plan)
        inherited_wrappers=tuple(Path(clean_path(item)) for item in plan['checkpoint_nfs_wrapper_paths'])
        external_roots=tuple(Path(clean_path(item)) for item in plan['checkpoint_external_paths'])
    wrappers = tuple(Path(allowed) for allowed in reference_external_roots) or inherited_wrappers
    if inherited_wrappers:
        backup_require(wrappers == inherited_wrappers,'NFS reference writer scope changed')

    def check_local(path):
        if wrappers:
            backup_require(reference_safe_writer_path(str(path),()) == path,
                           'NFS reference recovery path is not canonical')

    backend = only(
        query([
            *docker_command(), "inspect",
            snapshot["container_id"],
        ], True),
        "installed backend",
    )

    backup_require(
        backend.get("Id") == snapshot["container_id"]
        and backend.get("Image") == snapshot["image_id"],
        "Installed backend identity changed",
    )

    state = backend.get("State", {})

    backup_require(
        state.get("Running") is False
        and state.get("Restarting") is False
        and state.get("Paused") is False
        and state.get("Status") in ("created", "exited"),
        "Backend must be fully stopped before backup",
    )

    verify_backup_inhibitor(snapshot, backend)

    # Inspect all running containers, not merely containers
    # with this project's backend label.
    root = Path(snapshot["source"])
    check_local(root)
    root_id = inode_identity(root.stat())
    root_ancestors = {
        inode_identity(path.stat())
        for path in (root, *root.parents)
    }

    upload_identity = None
    if upload_root is not None:
        upload_root = Path(upload_root)
        check_local(upload_root)
        upload_identity = inode_identity(upload_root.stat())
        upload_ancestors = {
            inode_identity(path.stat())
            for path in (upload_root, *upload_root.parents)
        }
        mounts = backend.get('Mounts')
        backup_require(isinstance(mounts, list), 'Invalid backend mount inventory')
        labels = backend.get('Config', {}).get('Labels') or {}
        backup_require(
            labels.get('com.docker.compose.project') == snapshot['project']
            and labels.get('com.docker.compose.service') == 'backend'
            and str(labels.get('com.docker.compose.oneoff', '')).lower() == 'false',
            'SSD backup backend project mismatch',
        )
        for target, source in (('/storage', root), ('/ssd', upload_root)):
            selected = only([m for m in mounts if m.get('Destination') == target],
                            'backend backup mount')
            backup_require(
                selected.get('Type') == 'bind' and selected.get('RW') is True
                and selected.get('Source') == str(source)
                and not any(str(m.get('Destination', '')).startswith(target + '/')
                            for m in mounts),
                'SSD backup backend mount mismatch',
            )

    protected_external = {}
    for allowed in (*external_roots,*wrappers):
        path = Path(allowed)
        check_local(path)
        backup_require(path.is_absolute() and path.resolve(strict=True) == path and path.is_dir(),
                       'External writer fence root changed')
        info = path.stat()
        protected_external[path] = (inode_identity(info),
            {inode_identity(parent.stat()) for parent in path.parents})

    ids = query([
        *docker_command(), "ps", "-q", "--no-trunc",
    ]).splitlines()

    backup_require(
        all(re.fullmatch(r"[0-9a-f]{64}", cid) for cid in ids)
        and len(ids) == len(set(ids)),
        "Invalid running container inventory",
    )

    for cid in ids:
        item = only(
            query([*docker_command(), "inspect", cid], True),
            "running container",
        )

        backup_require(
            item.get("Id") == cid,
            "Running container identity changed",
        )

        labels = item.get("Config", {}).get("Labels") or {}

        backup_require(
            not (
                labels.get("com.docker.compose.project") ==
                snapshot["project"]
                and labels.get("com.docker.compose.service") ==
                "backend"
            ),
            "A project backend writer is still running",
        )

        mounts = item.get("Mounts")

        backup_require(
            isinstance(mounts, list),
            "Invalid running container mount inventory",
        )

        for mount in mounts:
            mode = mount.get("RW")

            backup_require(
                type(mode) is bool,
                "Unknown running container mount access",
            )

            if not mode or mount.get("Type") == "tmpfs":
                continue

            backup_require(
                mount.get("Type") in ("bind", "volume"),
                "Unqualified writable mount type",
            )

            source = mount.get("Source")

            backup_require(
                isinstance(source, str)
                and os.path.isabs(source),
                "Unqualified writable mount source",
            )

            path = (reference_safe_writer_path(source,wrappers) if wrappers
                    else Path(source).resolve(strict=True))

            # Compare filesystem identities as well as paths.
            # A bind alias of the root or its parent must not
            # hide a writable storage mount.
            if wrappers:
                reference_require_local(path,reference_blocked_mounts(reference_mountinfo()))
            source_id = inode_identity(path.stat())
            source_ancestors = {
                inode_identity(parent.stat())
                for parent in (path, *path.parents)
            }

            overlap = (
                path == root
                or root in path.parents
                or path in root.parents
                or source_id in root_ancestors
                or root_id in source_ancestors
            )

            if upload_identity is not None:
                # The SSD filesystem is exclusively reserved for staging. A
                # writable bind alias anywhere on it is not an admitted writer.
                overlap = overlap or (
                    path == upload_root or upload_root in path.parents
                    or path in upload_root.parents
                    or source_id in upload_ancestors
                    or upload_identity in source_ancestors
                    or source_id[0] == upload_identity[0]
                )
            for protected, (identity, ancestors) in protected_external.items():
                overlap = overlap or (
                    path == protected or protected in path.parents or path in protected.parents
                    or source_id in ancestors or identity in source_ancestors
                    or (protected not in wrappers and source_id[0] == identity[0])
                )
            backup_require(
                not overlap,
                "Writable container storage mount remains active",
            )

    return backend


def backup_fence(snapshot, fd, acquire):
    """The Bash parent owns fd throughout staging and publication."""
    backup_local_daemon()
    checked_storage(snapshot)

    backup_require(
        snapshot.get("type") == "bind"
        and snapshot.get("target") == "/storage",
        "Backup fence requires qualified legacy bind storage",
    )

    root = Path(snapshot["source"])

    backup_require(
        root.is_absolute()
        and str(root.resolve(strict=True)) == str(root),
        "Invalid backup storage root",
    )

    visible = root.lstat()
    opened = os.fstat(fd)

    backup_require(
        stat.S_ISDIR(visible.st_mode)
        and stat.S_ISDIR(opened.st_mode)
        and visible.st_uid == BACKUP_STORAGE_UID
        and opened.st_uid == BACKUP_STORAGE_UID
        and stat.S_IMODE(visible.st_mode) == 0o700
        and stat.S_IMODE(opened.st_mode) == 0o700
        and inode_identity(visible) == inode_identity(opened)
        and list(inode_identity(opened)) ==
        snapshot.get("bind_identity"),
        "Backup fence descriptor does not match storage root",
    )

    verify_backup_writers(snapshot)

    if not acquire:
        # An independent open-file description must be blocked
        # by the existing exclusive lock. Never silently
        # reacquire a missing lock just before publication.
        contender = os.open(
            root,
            os.O_RDONLY | os.O_DIRECTORY
            | os.O_NOFOLLOW | os.O_CLOEXEC,
        )

        try:
            backup_require(
                inode_identity(os.fstat(contender)) ==
                inode_identity(opened),
                "Storage root changed during lock verification",
            )

            try:
                fcntl.flock(
                    contender, fcntl.LOCK_EX | fcntl.LOCK_NB
                )
            except OSError as error:
                if error.errno not in (
                    errno.EAGAIN, errno.EWOULDBLOCK
                ):
                    raise
            else:
                raise StorageError(
                    "Backup fence was not held continuously"
                )
        finally:
            os.close(contender)

    # On acquisition this obtains the lock. On recheck it
    # confirms the inherited description is the lock owner,
    # rather than a different process owning the root lock.
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

    backup_require(
        inode_identity(root.lstat()) == inode_identity(opened),
        "Storage root changed after fence acquisition",
    )

    checked_storage(snapshot)
    verify_backup_writers(snapshot)




def verify_test_install_lock(fd):
    """Require the installer's actual inherited open-file description."""
    path = TEST_MAINTENANCE_ROOT.parent / "test-channel" / "install.lock"
    verify_inherited_operation_lock(path, fd)


def verify_inherited_operation_lock(path, fd):
    """A busy path alone is insufficient: caller must own the locked OFD."""

    qualified_state_path(path.parent)

    backup_require(
        type(fd) is int and fd >= 3,
        "Invalid inherited operation descriptor",
    )
    opened = os.fstat(fd)
    visible = path.lstat()
    backup_require(
        stat.S_ISREG(opened.st_mode)
        and stat.S_ISREG(visible.st_mode)
        and opened.st_uid == BACKUP_STATE_UID
        and opened.st_nlink == 1
        and stat.S_IMODE(opened.st_mode) == 0o600
        and inode_identity(opened) == inode_identity(visible),
        "Invalid inherited operation lock",
    )

    contender = os.open(
        path,
        os.O_RDWR | os.O_NOFOLLOW
        | os.O_NONBLOCK | os.O_CLOEXEC,
    )

    try:
        backup_require(
            inode_identity(os.fstat(contender)) ==
            inode_identity(opened),
            "Operation lock identity changed",
        )

        try:
            fcntl.flock(
                contender, fcntl.LOCK_EX | fcntl.LOCK_NB
            )
        except OSError as error:
            if error.errno not in (
                errno.EAGAIN, errno.EWOULDBLOCK
            ):
                raise
        else:
            raise StorageError("Operation lock is not held")
    finally:
        os.close(contender)

    # An unrelated process holding the lock is insufficient.
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def verify_user_recovery_locks(environment):
    """Require both inherited OFDs from the trusted recovery window.

    A valid environment alone is not authorization.
    Never create missing locks or release the caller's descriptors.
    """
    backup_require(
        sys.platform == "linux" and os.geteuid() == 0,
        "User recovery requires a root Linux host",
    )

    backup_require(
        environment.get("HOMECLOUD_CONFIG_MODE")
        == "user-recovery-v1",
        "Invalid user recovery mode",
    )

    keys = (
        "HOMECLOUD_RECOVERY_OPERATION_FD",
        "HOMECLOUD_RECOVERY_INSTALL_FD",
    )

    descriptors = []

    for key in keys:
        value = environment.get(key)

        backup_require(
            type(value) is str
            and re.fullmatch(r"[1-9][0-9]{0,8}", value)
            is not None,
            "Invalid user recovery descriptor",
        )

        descriptor = int(value)

        backup_require(
            descriptor >= 3,
            "Invalid user recovery descriptor",
        )

        descriptors.append(descriptor)

    shared, local = descriptors

    backup_require(
        shared != local,
        "Duplicate user recovery descriptors",
    )

    paths = (
        RELEASE_MAINTENANCE_ROOT / RELEASE_OPERATION_LOCK,
        RELEASE_UPDATER_ROOT / "status" / "install.lock",
    )

    identities = set()

    for path, fd in zip(paths, descriptors):
        qualified_state_path(path.parent)

        opened = os.fstat(fd)
        visible = path.lstat()

        backup_require(
            stat.S_ISREG(opened.st_mode)
            and stat.S_ISREG(visible.st_mode)
            and opened.st_uid == BACKUP_STATE_UID
            and opened.st_gid == BACKUP_STATE_GID
            and visible.st_gid == BACKUP_STATE_GID
            and opened.st_nlink == 1
            and stat.S_IMODE(opened.st_mode) == 0o600
            and inode_identity(opened) == inode_identity(visible),
            "Unsafe user recovery lock identity",
        )

        identity = inode_identity(opened)

        backup_require(
            identity not in identities,
            "Duplicate user recovery lock identity",
        )

        identities.add(identity)

        verify_inherited_operation_lock(path, fd)

        backup_require(
            inode_identity(path.lstat()) == identity,
            "User recovery lock identity changed",
        )

    return shared, local


USER_RECOVERY_RUNTIME_KEYS = frozenset((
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

USER_RECOVERY_ROOT = Path(__file__).resolve().parent.parent
USER_RECOVERY_STATUS_GID = 65533
USER_RECOVERY_MAX_LOCK = 2 * 1024 * 1024



def ordinary_path_device(path):
    if path.resolve(strict=True) != path:
        raise StorageError('ordinary recovery path is not canonical')
    info = path.lstat()
    host = upload_host_path(path).stat()
    backup_require(stat.S_ISDIR(info.st_mode) and inode_identity(info) == inode_identity(host),
                   'ordinary recovery path differs from the host')
    return info.st_dev


def ordinary_offsite_location(path, *, private):
    from restore_storage import external_mount_id

    qualified_state_path(path)
    backup_require(inode_identity(Path('/proc/self/ns/mnt').stat()) ==
                   inode_identity(Path('/proc/1/ns/mnt').stat()),
                   'ordinary recovery requires the host mount namespace')
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        visible = path.lstat()
        backup_require(stat.S_ISDIR(info.st_mode) and info.st_uid == info.st_gid == 0
                       and not info.st_mode & 0o022
                       and (not private or stat.S_IMODE(info.st_mode) == 0o700)
                       and inode_identity(info) == inode_identity(visible)
                       and ordinary_path_device(path) == info.st_dev,
                       'private ordinary recovery directory refused')
        return info.st_dev, info.st_ino, external_mount_id(fd)
    finally:
        os.close(fd)


def ordinary_block_roots(device):
    """Use kernel topology to exclude aliases and sibling partitions.

    This proves separate host-visible backing disks, not geographic custody
    or separation of a hypervisor's invisible datastore.
    """
    visited = set()
    sysfs = Path('/sys/dev/block')

    def visit(path, ancestry=()):
        node = path.resolve(strict=True)
        if node in ancestry or not node.is_relative_to(Path('/sys/devices')) or len(ancestry) >= 16:
            raise StorageError('ordinary recovery storage topology refused')
        visited.add(node)
        if len(visited) > 128:
            raise StorageError('ordinary recovery storage topology budget exceeded')
        ancestry = (*ancestry, node)
        if (node / 'partition').is_file():
            return visit(node.parent, ancestry)
        slaves = sorted((node / 'slaves').iterdir())
        if slaves:
            return set().union(*(visit(child, ancestry) for child in slaves))
        if (re.match(r'(?:loop|ram|zram|md|dm-|nbd)', node.name)
                or (Path('/sys/block') / node.name).resolve(strict=True) != node):
            raise StorageError('ordinary recovery requires identifiable backing disks')
        raw = (node / 'dev').read_text(encoding='ascii').strip()
        if not re.fullmatch(r'[0-9]+:[0-9]+', raw):
            raise StorageError('invalid ordinary recovery backing identity')
        return {os.makedev(*(int(part) for part in raw.split(':')))}

    return visit(sysfs / f'{os.major(device)}:{os.minor(device)}')


def qualify_ordinary_offsite(local, remote, mount, uuid, protected, preflight,
                             *, data_paths, key_paths, writable):
    """Inspect an existing, separately approved ext4/XFS archive destination."""
    try:
        backup_require(sys.platform == 'linux' and os.geteuid() == 0,
                       'ordinary offsite verification requires a root Linux host')
        for key in ('_ext_mountinfo', '_ext_mount', '_ext_uuid_devices'):
            backup_require(callable(preflight.get(key)), 'signed offsite preflight unavailable')
        qualified_state_path(mount)
        backup_require(remote == mount or mount in remote.parents,
                       'ordinary offsite destination is outside its approved mount')

        def observe():
            mount_id, dev, fsroot, kind, _, readonly = preflight['_ext_mount'](
                mount, preflight['_ext_mountinfo']())
            backup_require(fsroot == '/' and kind in ('ext4', 'xfs') and (not writable or not readonly)
                           and preflight['_ext_uuid_devices']().get(uuid) == {dev},
                           'independent ordinary offsite filesystem refused')
            local_id = ordinary_offsite_location(local, private=True)
            mount_identity = ordinary_offsite_location(mount, private=False)
            remote_id = ordinary_offsite_location(remote, private=True)
            backup_require(mount_identity[0] == remote_id[0] == dev
                           and mount_identity[2] == remote_id[2] == mount_id,
                           'ordinary offsite directory is not on its approved mount')
            live_devices = {ordinary_path_device(path) for path in protected}
            data_devices = {ordinary_path_device(path) for path in data_paths}
            key_devices = {ordinary_path_device(path.parent) for path in key_paths}
            local_device = local_id[0]
            reserved = {ordinary_path_device(Path('/')), local_device,
                        *live_devices, *key_devices}
            backup_require(local_device not in data_devices and dev not in reserved,
                           'ordinary backup filesystem aliases protected data or keys')
            remote_backing = ordinary_block_roots(dev)
            live_backing = set().union(*(ordinary_block_roots(value) for value in reserved))
            backup_require(remote_backing and remote_backing.isdisjoint(live_backing),
                           'ordinary offsite shares a backing disk')
            return (kind, local_id, mount_identity, remote_id, live_backing, remote_backing)

        before = observe()
        backup_require(observe() == before, 'ordinary offsite authority changed')
        kind, local_id, mount_identity, remote_id, _, _ = before
        return {'uuid':uuid, 'filesystem_type':kind, 'offsite_identity':list(remote_id),
                'local_identity':list(local_id), 'mount_identity':list(mount_identity)}
    except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError) as error:
        if isinstance(error, StorageError):
            raise
        raise StorageError('ordinary offsite physical evidence refused') from None


def user_recovery_runtime_root(environment):
    """Resolve the installed Compose root from a private staged helper only for a checkpoint."""
    helper_raw = environment.get('HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT')
    if helper_raw is None:
        return USER_RECOVERY_ROOT

    root_raw = environment.get('HOMECLOUD_RECOVERY_ROOT', '')
    root = Path(root_raw)
    directory_raw = environment.get('HOMECLOUD_UPDATE_CHECKPOINT_DIR', '')
    directory = Path(directory_raw)
    staged = root.parent / '.homecloud-updater' / directory.name / 'repo'
    backup_require(
        environment.get('HOMECLOUD_CONFIG_MODE') == 'user-recovery-v1'
        and root.is_absolute() and root != Path('/') and str(root) == root_raw and root != staged
        and str(directory) == directory_raw and directory.parent == RELEASE_UPDATER_ROOT / 'checkpoints'
        and bool(re.fullmatch(r'[a-f0-9]{64}', directory.name))
        and environment.get('BACKUP_DIR') == directory_raw
        and helper_raw == str(staged) and staged == USER_RECOVERY_ROOT,
        'Staged update checkpoint helper identity mismatch',
    )
    qualified_state_path(root)
    qualified_state_path(staged)
    for path in (staged.parent, staged.parent.parent):
        backup_require(
            stat.S_IMODE(path.lstat().st_mode) == 0o700,
            'Staged update checkpoint helper ancestry is not private',
        )
    return root


def read_user_recovery_file(path, mode, gid, limit):
    """Read a bounded trusted file without following symlinks."""
    qualified_state_path(path.parent)

    fd = os.open(
        path,
        os.O_RDONLY | os.O_NOFOLLOW
        | os.O_NONBLOCK | os.O_CLOEXEC,
    )

    with os.fdopen(fd, "rb") as stream:
        opened = os.fstat(stream.fileno())
        visible = path.lstat()

        backup_require(
            stat.S_ISREG(opened.st_mode)
            and stat.S_ISREG(visible.st_mode)
            and opened.st_uid == BACKUP_STATE_UID
            and opened.st_gid == gid
            and opened.st_nlink == 1
            and stat.S_IMODE(opened.st_mode) == mode
            and inode_identity(opened) == inode_identity(visible)
            and 0 < opened.st_size <= limit,
            "Unsafe user recovery identity file",
        )

        if hasattr(os, "listxattr"):
            backup_require(
                not any(
                    attr in (
                        "system.posix_acl_access",
                        "system.posix_acl_default",
                    )
                    for attr in os.listxattr(stream.fileno())
                ),
                "Unsafe user recovery file ACL",
            )

        data = stream.read(limit + 1)
        current = os.fstat(stream.fileno())

        backup_require(
            len(data) == opened.st_size
            and len(data) <= limit
            and current.st_size == opened.st_size
            and current.st_mtime_ns == opened.st_mtime_ns
            and current.st_ctime_ns == opened.st_ctime_ns
            and inode_identity(path.lstat())
                == inode_identity(opened),
            "User recovery identity file changed",
        )

    return data


def verify_user_recovery_identity(environment, *, include_manifest=False):
    """Validate a handoff while both worker OFDs remain held.

    This verifier does not launch Recovery and is not a
    replacement for the host worker's signature admission.
    """
    verify_user_recovery_locks(environment)
    manual = read_manual_ssd_recovery_intent(environment)

    root = user_recovery_runtime_root(environment)

    backup_require(
        environment.get("HOMECLOUD_RECOVERY_ROOT") == str(root)
        and root.is_absolute()
        and root.resolve(strict=True) == root,
        "User recovery deployment root mismatch",
    )

    qualified_state_path(root)

    runtime_path = (
        RELEASE_MAINTENANCE_ROOT.parent / "runtime.env"
    )

    backup_require(
        environment.get("HOMECLOUD_RECOVERY_RUNTIME_ENV")
        == str(runtime_path),
        "User recovery runtime path mismatch",
    )

    runtime_hash = environment.get(
        "HOMECLOUD_RECOVERY_RUNTIME_SHA256", ""
    )

    manifest_hash = environment.get(
        "HOMECLOUD_RECOVERY_MANIFEST_SHA256", ""
    )

    for digest in (runtime_hash, manifest_hash):
        backup_require(
            type(digest) is str
            and re.fullmatch(r"[a-f0-9]{64}", digest),
            "Invalid user recovery fingerprint",
        )

    raw = read_user_recovery_file(
        runtime_path, 0o600,
        BACKUP_STATE_GID, 65536,
    )

    backup_require(
        hashlib.sha256(raw).hexdigest() == runtime_hash,
        "User recovery runtime fingerprint mismatch",
    )

    backup_require(
        raw.endswith(bytes((10,))),
        "Invalid user recovery runtime format",
    )

    values = {}

    try:
        lines = raw.decode("utf-8").splitlines()
    except UnicodeError:
        raise StorageError(
            "Invalid user recovery runtime encoding"
        ) from None

    for line in lines:
        key, separator, value = line.partition("=")

        backup_require(
            separator == "="
            and key not in values
            and (
                key in SHARE_POLICY_KEYS
                or key in USER_RECOVERY_RUNTIME_KEYS
                and re.fullmatch(r"[A-Za-z0-9_./:@=+,-]+", value)
            ),
            "Invalid user recovery runtime entry",
        )

        if key in SHARE_POLICY_KEYS and value.startswith("'") and value.endswith("'"):
            value = value[1:-1]
        values[key] = value

    backup_require(
        USER_RECOVERY_RUNTIME_KEYS.issubset(values),
        "Incomplete user recovery runtime",
    )
    validate_share_policy(values)

    if manual is not None:
        backup_require(values["UPDATE_CHANNEL"] == manual["channel"],
                       "Manual SSD recovery channel differs from the verified runtime")
    signed_test_window = manual is not None or "HOMECLOUD_UPDATE_CHECKPOINT_DIR" in environment
    backup_require(
        values["UPDATE_CHANNEL"] == "release" or
        (values["UPDATE_CHANNEL"] == "test" and signed_test_window),
        "User recovery requires RELEASE channel",
    )

    backup_require(
        values["COMPOSE_PROJECT_NAME"]
        == environment.get("HOMECLOUD_RECOVERY_PROJECT"),
        "User recovery Compose project mismatch",
    )

    path = (
        RELEASE_UPDATER_ROOT / "status"
        / "installed-lock.json"
    )

    payload = read_user_recovery_file(
        path, 0o640,
        USER_RECOVERY_STATUS_GID,
        USER_RECOVERY_MAX_LOCK,
    )

    def unique_object(pairs):
        result = {}

        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate JSON key")

            result[key] = value

        return result

    try:
        lock = json.loads(
            payload, object_pairs_hook=unique_object
        )
    except (ValueError, UnicodeError):
        raise StorageError(
            "Invalid installed release manifest"
        ) from None

    is_test = values["UPDATE_CHANNEL"] == "test"

    expected_format = (
        "homecloud-test-bundle-v1" if is_test
        else "homecloud-ci-candidate-v1"
    )

    backup_require(
        type(lock) is dict
        and lock.get("format") == expected_format
        and (
            not is_test
            or (
                signed_test_window and lock.get("channel") == "test"
                and lock.get("platform") == "linux/amd64"
            )
        ),
        "Invalid installed signed manifest",
    )

    body = dict(lock)

    embedded_hash = body.pop("manifest_sha256", None)

    actual_hash = hashlib.sha256(
        json.dumps(
            body,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=True,
        ).encode()
    ).hexdigest()

    backup_require(
        embedded_hash == actual_hash == manifest_hash,
        "Installed release manifest fingerprint mismatch",
    )

    images = lock.get("images")

    backup_require(
        type(images) is dict
        and set(images) == {"backend", "frontend"},
        "Invalid installed recovery image pair",
    )

    for role in ("backend", "frontend"):
        image = images[role]

        backup_require(
            type(image) is dict
            and type(image.get("repository")) is str
            and type(image.get("digest")) is str
            and re.fullmatch(
                r"sha256:[a-f0-9]{64}",
                image["digest"],
            )
            and (
                lock.get("platform") == "linux/amd64"
                if is_test
                else image.get("platform") == "linux/amd64"
            ),
            "Invalid installed recovery image",
        )

        expected = (
            image["repository"] + "@" + image["digest"]
        )

        backup_require(
            values["RELEASE_" + role.upper() + "_IMAGE"]
            == expected,
            "User recovery installed image mismatch",
        )

    # Recheck the exact caller-owned OFDs before returning.
    verify_user_recovery_locks(environment)

    # Internal use only. Contains runtime secrets.
    return (values, lock) if include_manifest else values


def read_test_backup_checkpoint(backup_id, *, capturing=False):
    path = TEST_MAINTENANCE_ROOT.parent / "test-channel" / "pending.json"

    qualified_state_path(path.parent)

    backup_require(
        (capturing and backup_id is None)
        or (not capturing and isinstance(backup_id, str) and re.fullmatch(
            r"[0-9]{8}_[0-9]{6}_[a-f0-9]{8}", backup_id
        ) is not None),
        "Invalid TEST backup identity",
    )

    fd = os.open(
        path,
        os.O_RDONLY | os.O_NOFOLLOW
        | os.O_NONBLOCK | os.O_CLOEXEC,
    )

    with os.fdopen(fd, "r") as stream:
        info = os.fstat(stream.fileno())

        backup_require(
            stat.S_ISREG(info.st_mode)
            and info.st_uid == BACKUP_STATE_UID
            and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == 0o600
            and 0 < info.st_size <= 1024 * 1024,
            "Unsafe TEST backup checkpoint",
        )

        transaction = json.load(stream)

    marker_identity = transaction.get("backup_maintenance")

    backup_require(
        transaction.get("format") == "homecloud-test-transaction-v1"
        and transaction.get("phase") == "BACKUP"
        and (capturing or transaction.get("backup_id") == backup_id)
        and isinstance(marker_identity, list)
        and len(marker_identity) == 2
        and all(type(value) is int and value >= 0
                for value in marker_identity)
        and marker_identity[1] > 0,
        "Verified TEST backup checkpoint required",
    )

    return marker_identity


def verify_backup_capture(snapshot, operation_fd, marker_identity, *, upload_root=None, external_roots=(),
                          reference_external_roots=()):
    """Capture belongs to this maintenance owner, never an existing restore."""
    backup_require(
        isinstance(marker_identity, list) and len(marker_identity) == 2
        and all(type(value) is int and value >= 0 for value in marker_identity)
        and marker_identity[1] > 0,
        "Invalid capture marker identity",
    )
    state = (TEST_MAINTENANCE_ROOT if test_channel(snapshot["project"])
             else RELEASE_MAINTENANCE_ROOT)
    lock = (state.parent / "test-channel" / "install.lock"
            if test_channel(snapshot["project"])
            else state / RELEASE_OPERATION_LOCK)
    verify_inherited_operation_lock(lock, operation_fd)
    qualified_state_path(state)
    assert_no_restore_in_progress(state)
    if test_channel(snapshot["project"]):
        backup_require(read_test_backup_checkpoint(None, capturing=True) == marker_identity,
                       "Capture differs from TEST backup checkpoint")
    options = {} if upload_root is None else {'upload_root':upload_root}
    if external_roots:
        options['external_roots'] = external_roots
    if reference_external_roots:
        options['reference_external_roots'] = reference_external_roots
    backend = verify_backup_writers(snapshot,**options)
    verify_backup_inhibitor(snapshot, backend, expected_identity=marker_identity)


def assert_no_restore_in_progress(state):
    backup_require(
        not any(name in ("restore.pending.json", "replacement.pending.json", "site-edge.pending.json") or name.startswith("restore-migration.")
                for name in os.listdir(state)),
        "Unfinished restore prevents backup capture",
    )


def upload_empty_inventory(fd, root, physical):
    """Prove staging has no file payload; never remove even empty directories."""
    opened = os.fstat(fd)
    expected = physical['workspace_identity']
    backup_require(
        stat.S_ISDIR(opened.st_mode)
        and root.resolve(strict=True) == root
        and list(inode_identity(opened)) == expected
        and list(inode_identity(root.lstat())) == expected,
        'SSD workspace changed during writer fence',
    )
    names = sorted(os.listdir(fd))
    marker = '.homecloud-storage-identity'
    backup_require(marker in names, 'SSD marker missing during writer fence')
    marker_info = os.stat(marker, dir_fd=fd, follow_symlinks=False)
    backup_require(
        stat.S_ISREG(marker_info.st_mode) and marker_info.st_nlink == 1
        and list(inode_identity(marker_info)) == physical['marker_identity'],
        'SSD marker changed during writer fence',
    )
    entries = []
    for name in names:
        if name == marker:
            continue
        backup_require(
            name == 'multipart-ingress'
            or re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', name),
            'Unknown SSD workspace entry prevents backup',
        )
        before = os.stat(name, dir_fd=fd, follow_symlinks=False)
        backup_require(stat.S_ISDIR(before.st_mode), 'SSD payload prevents backup')
        child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                        dir_fd=fd)
        try:
            info = os.fstat(child)
            backup_require(
                inode_identity(info) == inode_identity(before)
                and info.st_dev == opened.st_dev and info.st_uid == opened.st_uid
                and info.st_mode & 0o022 == 0
                and not os.listdir(child)
                and inode_identity(os.stat(name, dir_fd=fd, follow_symlinks=False))
                    == inode_identity(info),
                'Unknown or nonempty SSD upload directory prevents backup',
            )
            entries.append([name, info.st_dev, info.st_ino])
        finally:
            os.close(child)
    after = os.fstat(fd)
    backup_require(
        names == sorted(os.listdir(fd))
        and (opened.st_mtime_ns, opened.st_ctime_ns) == (after.st_mtime_ns, after.st_ctime_ns)
        and list(inode_identity(root.lstat())) == expected,
        'SSD workspace changed during inventory',
    )
    return hashlib.sha256(json.dumps(entries, separators=(',', ':')).encode()).hexdigest()


# ON requires the SSD journal schema. The historical guard alone deliberately
# supports older schemas where those tables did not yet exist.
UPLOAD_PENDING_SCHEMA = b"""DO $ssd_backup$
BEGIN
  IF to_regclass('public.upload_workspaces') IS NULL OR
     to_regclass('public.upload_sessions') IS NULL OR
     to_regclass('public.upload_chunks') IS NULL OR
     to_regclass('public.ssd_finalization_operations') IS NULL THEN
    RAISE EXCEPTION 'Missing SSD recovery schema';
  END IF;
  IF EXISTS (SELECT 1 FROM public.upload_sessions
       WHERE ("workspaceId" IS NULL OR "workspaceId" <> '87798389-88af-4ea5-a3e7-8e69a3c7bb01'::uuid)
         AND (status IS NULL OR status NOT IN ('completed','aborted'))) THEN
    RAISE EXCEPTION 'Nonterminal SSD/nonlegacy upload';
  END IF;
END $ssd_backup$;
"""



def verify_upload_workspace_flock(fd, root, *, mount_id=None):
    """Prove the existing OFD still owns the fence; never acquire a new lock."""
    contender = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        backup_require(inode_identity(os.fstat(contender)) == inode_identity(os.fstat(fd)),
                       'SSD workspace changed during lock verification')
        if mount_id is not None:
            from restore_storage import external_mount_id
            backup_require(external_mount_id(contender) == external_mount_id(fd) == mount_id,
                           'SSD workspace mount changed during lock verification')
        try:
            fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            if error.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                raise
        else:
            raise StorageError('SSD workspace fence lock lost')
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        os.close(contender)


@contextmanager
def ordinary_ssd_writer_fence(environment, expected, operation_fd, *,
                              action, generation, verify_writer_inhibition):
    """Guard the exact empty SSD workspace in an already inhibited operation.

    The caller must own the ordinary maintenance receipt and durable writer
    inhibition, validate that scope in verify_writer_inhibition, and keep it
    retained on failure. This helper never drains, stops or starts a service
    and cannot be reached through legacy/validate/checkpoint authority.
    """
    from recovery_config import load_ordinary_ssd_recovery_config
    from restore_storage import external_mount_id

    try:
        backup_require(action in ('backup', 'restore') and callable(verify_writer_inhibition)
                       and type(expected) is dict, 'explicit ordinary writer action required')
        approved = json.loads(json.dumps(expected))
        intent = approved['intent']
        backup_require((intent['action'], intent['generation']) == (action, generation)
                       and intent['upload_contract']['mode'] == 'on',
                       'ordinary SSD writer fence scope differs')

        def requalify():
            backup_require(verify_user_recovery_locks(environment)[0] == operation_fd
                           and load_ordinary_ssd_recovery_config(environment, action=action,
                                                                  generation=generation) == approved,
                           'ordinary SSD writer authority changed')

        requalify()
        plan = approved['plan']
        root = Path(clean_path(plan['upload_mount'])) / 'homecloud-upload'
        physical = plan['upload_physical']
        fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            mount_id = external_mount_id(fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            initial = upload_empty_inventory(fd, root, physical)
            active = True

            def confirm(*, full=True):
                backup_require(active, 'ordinary SSD workspace fence inactive')
                verify_upload_workspace_flock(fd, root, mount_id=mount_id)
                if not full:
                    return None
                requalify()
                verify_writer_inhibition()
                backup_require(upload_empty_inventory(fd, root, physical) == initial,
                               'ordinary SSD workspace inventory changed')
                verify_upload_workspace_flock(fd, root, mount_id=mount_id)
                return initial

            try:
                confirm()
                yield confirm
                confirm()
            finally:
                active = False
        finally:
            os.close(fd)
    except (OSError, ValueError, KeyError, TypeError) as error:
        if isinstance(error, StorageError):
            raise
        raise StorageError('ordinary SSD workspace fence refused') from None


@contextmanager
def _upload_backup_quiescence_window(snapshot, operation_fd, marker_identity):
    """Hold the SSD writer fence through a caller's capture/publication.

    The caller receives a revalidation function, not the lock descriptor.
    Revalidate immediately before publishing and keep maintenance inhibited
    until the enclosing checkpoint scope exits successfully.
    No service is stopped, started or reconfigured here. The caller owns
    maintenance and must retain it on every failure, including exit failure.
    """
    from recovery_config import qualify_user_upload_recovery_config, signed_recovery_source,verify_checkpoint_append_retired
    try:
        environment = os.environ
        plan = qualify_user_upload_recovery_config(environment, verify_physical=True)
        physical = plan['upload_physical']
        backup_require(plan['upload_contract']['mode'] == 'on' and type(physical) is dict,
                       'SSD ON physical recovery plan required')
        runtime, manifest = verify_user_recovery_identity(environment, include_manifest=True)
        backup_require(
            plan['manifest_sha256'] == manifest['manifest_sha256']
            and plan['runtime_sha256'] == environment['HOMECLOUD_RECOVERY_RUNTIME_SHA256']
            and verify_user_recovery_locks(environment)[0] == operation_fd
            and snapshot['project'] == runtime['COMPOSE_PROJECT_NAME']
            and snapshot['source'] == runtime['HDD_STORAGE_DIR']
            and snapshot['type'] == 'bind' and snapshot['target'] == '/storage',
            'SSD backup handoff or storage mismatch',
        )
        backup_require(
            list(inode_identity(Path(snapshot['source']).lstat())) == snapshot['bind_identity'],
            'Permanent storage changed before SSD qualification',
        )
        relative = 'scripts/recovery-pending.sql'
        guard = signed_recovery_source(sys.modules[__name__], user_recovery_runtime_root(environment),
                                       manifest, relative)
        append='checkpoint_nfs_reference' in plan
        if append:
            verify_checkpoint_append_retired(environment,plan)
            relative='deploy/user/update-db-checkpoint.py'
            signed=signed_recovery_source(sys.modules[__name__],user_recovery_runtime_root(environment),manifest,relative)
            module={'__name__':'homecloud_signed_append_checkpoint_guard','__file__':str(user_recovery_runtime_root(environment)/relative)}
            exec(compile(signed,module['__file__'],'exec'),module)
            append_guard=module.get('_ORDINARY_APPEND_GUARD');external_guard=module.get('_ORDINARY_EXTERNAL_GUARD')
            backup_require(all(type(v) is bytes and 0<len(v)<=8192 for v in (append_guard,external_guard)),
                           'signed NFS append checkpoint pending guard unavailable')
        root = Path(clean_path(plan['upload_mount'])) / 'homecloud-upload'
        with ExitStack() as stack:
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            stack.callback(os.close, fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            verify_backup_capture(snapshot, operation_fd, marker_identity, upload_root=root)
            empty = upload_empty_inventory(fd, root, physical)
            def pending_check():
                if append:verify_checkpoint_append_retired(environment,plan)
                result = subprocess.run(
                    [*plan['compose_argv'], '--project-name', snapshot['project'], 'exec', '-T', 'db',
                     'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'homecloud', '-d', 'homecloud'],
                    input=b'BEGIN READ ONLY;\n' + UPLOAD_PENDING_SCHEMA + guard + (external_guard+append_guard if append else b'') + b'\nCOMMIT;\n',
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120, check=False,
                )
                backup_require(result.returncode == 0, 'Pending SSD/copy state or schema refused')
                if append:verify_checkpoint_append_retired(environment,plan)

            def recheck():
                backup_require(qualify_user_upload_recovery_config(environment, verify_physical=True) == plan,
                               'SSD recovery authority changed during writer fence')
                backup_require(verify_user_recovery_locks(environment)[0] == operation_fd,
                               'SSD recovery operation lock changed')
                verify_backup_capture(snapshot, operation_fd, marker_identity, upload_root=root)
                backup_require(upload_empty_inventory(fd, root, physical) == empty,
                               'SSD workspace inventory changed during writer fence')
                backup_require(
                    list(inode_identity(Path(snapshot['source']).lstat())) == snapshot['bind_identity'],
                    'Permanent storage changed during SSD qualification',
                )

            pending_check()
            recheck()
            evidence = {'format': 'homecloud-ssd-quiescence-v1',
                        'manifest_sha256': plan['manifest_sha256'], 'runtime_sha256': plan['runtime_sha256'],
                        'upload_contract': plan['upload_contract'], 'upload_physical': physical,
                        'workspace_inventory_sha256': empty,
                        'marker_identity': list(marker_identity),
                        'container_id': snapshot['container_id'],
                        'storage_identity': list(snapshot['bind_identity']),
                        'pending_guard_sha256': hashlib.sha256(guard).hexdigest()}
            # Keep immutable copies of the plan and evidence across caller code.
            plan = json.loads(json.dumps(plan))
            physical = plan['upload_physical']
            frozen = json.dumps(evidence, sort_keys=True)
            active = True
            snapshot = json.loads(json.dumps(snapshot))
            marker_identity = list(marker_identity)

            def confirm():
                backup_require(active, 'SSD writer fence is no longer active')
                # Independently prove the exclusive lock still belongs to this
                # open-file description. Never silently reacquire a lost lock.
                verify_upload_workspace_flock(fd, root)
                recheck()
                pending_check()
                recheck()
                return json.loads(frozen)

            try:
                yield json.loads(frozen), confirm
            finally:
                active = False
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        if isinstance(error, StorageError):
            raise
        raise StorageError('SSD backup quiescence refused') from None


@contextmanager
def upload_checkpoint_fence(snapshot, operation_fd, marker_identity, *, publish=None):
    """Checkpoint scope; the optional final publisher runs under the SSD lock.

    Body artifacts are provisional until the exit check succeeds. The final
    publisher must only persist the checked receipt, never clear maintenance,
    launch writers, or perform a new capture. No publisher runs on body or
    final-check failure. The enclosing operation still owns the inhibitor.
    """
    with _upload_backup_quiescence_window(snapshot, operation_fd, marker_identity) as (evidence, confirm):
        yield evidence, confirm
        verified = confirm()
        if publish is not None:
            publish(verified)


def qualify_upload_backup_quiescence(snapshot, operation_fd, marker_identity):
    """Diagnostic only: the returned evidence does not retain the SSD lock."""
    with _upload_backup_quiescence_window(snapshot, operation_fd, marker_identity) as (evidence, _):
        return evidence


def verify_backup_completion_data(snapshot, allow_retained_swap=False):
    """Recheck data admission while the storage root is fenced."""
    sql = Path(__file__).with_name("recovery-pending.sql")

    with sql.open("rb") as stream:
        result = subprocess.run(
            [
                *compose_command(), "exec", "-T", "db",
                "psql", "-X", "-v", "ON_ERROR_STOP=1",
                "-U", os.environ["DB_USER"],
                "-d", os.environ["DB_NAME"],
            ],
            stdin=stream,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=120,
        )

    backup_require(
        result.returncode == 0,
        "Pending recovery state prevents maintenance completion",
    )

    command = storage_command(
        snapshot, "ro", snapshot["image_id"],
        [
            "sh", "-c",
            'for name in ' + (
                '.restore-staging' if allow_retained_swap
                else '.restore-staging .restore-swap'
            ) + '; do '
            'if [ -e "$1/$name" ] || [ -L "$1/$name" ]; then '
            'exit 1; fi; done',
            "recovery-storage", snapshot["target"],
        ],
    )

    result = subprocess.run(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=120,
    )

    backup_require(
        result.returncode == 0,
        "Retained restore artifacts prevent maintenance completion",
    )


def finish_test_backup(snapshot, marker_identity):
    backup_require(
        test_channel(snapshot.get("project"))
        and snapshot.get("type") == "bind",
        "Only qualified TEST backup may complete maintenance",
    )

    finish_backup_maintenance(snapshot, marker_identity)


def finish_backup_maintenance(snapshot, marker_identity, *, before_restart=None):
    """Internal completion under the actual storage-root fence."""
    fd = os.open(
        snapshot["source"],
        os.O_RDONLY | os.O_DIRECTORY
        | os.O_NOFOLLOW | os.O_CLOEXEC,
    )

    try:
        # This is a new exclusive acquisition after backup.sh
        # has finished and independent artifact verification passed.
        backup_fence(snapshot, fd, acquire=True)

        verify_backup_completion_data(snapshot)

        backup_fence(snapshot, fd, acquire=False)

        backend = verify_backup_writers(snapshot)

        if before_restart is not None:
            backup_require(callable(before_restart),'invalid append restart handoff')
            before_restart()
        verify_backup_inhibitor(
            snapshot,
            backend,
            expected_identity=marker_identity,
            clear=True,
        )
    finally:
        os.close(fd)



RELEASE_PROJECT_ROOT = Path("/opt/homecloud")


def release_recovery_root():
    return verified_user_recovery_root() or RELEASE_PROJECT_ROOT

RELEASE_OPERATION_LOCK = "release-operation.lock"
RELEASE_UPDATER_ROOT = Path("/var/lib/homecloud-update")
POSTGRES_TRANSITION_RECEIPT = "postgres-transition.pending.json"


def assert_no_release_foreign_transaction():
    """Called under the shared RELEASE operation lock.

    Never open or interpret a foreign journal. Its presence,
    including malformed filesystem objects, blocks admission.
    """
    qualified_state_path(RELEASE_MAINTENANCE_ROOT)

    edge = RELEASE_MAINTENANCE_ROOT / "site-edge.pending.json"
    try:
        edge.lstat()
    except FileNotFoundError:
        pass
    else:
        raise StorageError("Unfinished site edge enrollment requires operator review")

    transition = (
        RELEASE_MAINTENANCE_ROOT
        / POSTGRES_TRANSITION_RECEIPT
    )

    try:
        transition.lstat()
    except FileNotFoundError:
        pass
    else:
        raise StorageError(
            "Unfinished PostgreSQL transition requires operator review"
        )

    root = RELEASE_UPDATER_ROOT

    # Verify ancestry before treating an absent directory
    # as the legacy installation without a user updater.
    qualified_state_path(root.parent)

    try:
        root.lstat()
    except FileNotFoundError:
        return

    qualified_state_path(root)

    status = root / "status"

    # An existing updater root with a missing or unsafe
    # status directory is not a legacy installation.
    qualified_state_path(status)

    journal = status / "transaction.json"

    try:
        journal.lstat()
    except FileNotFoundError:
        return

    raise StorageError(
        "Unfinished RELEASE updater transaction requires operator review"
    )


def acquire_release_operation_lock():
    """One persistent root-only lock for RELEASE operations."""
    root = RELEASE_MAINTENANCE_ROOT

    qualified_state_path(root)

    info = root.lstat()

    backup_require(
        stat.S_ISDIR(info.st_mode)
        and info.st_uid == BACKUP_STATE_UID
        and info.st_gid == BACKUP_STATE_GID
        and stat.S_IMODE(info.st_mode) == 0o711,
        "Unsafe RELEASE maintenance directory",
    )

    path = root / RELEASE_OPERATION_LOCK

    fd = os.open(
        path,
        os.O_CREAT | os.O_RDWR
        | os.O_NOFOLLOW | os.O_NONBLOCK
        | os.O_CLOEXEC,
        0o600,
    )

    try:
        opened = os.fstat(fd)
        visible = path.lstat()

        backup_require(
            stat.S_ISREG(opened.st_mode)
            and opened.st_uid == BACKUP_STATE_UID
            and opened.st_gid == BACKUP_STATE_GID
            and opened.st_nlink == 1
            and stat.S_IMODE(opened.st_mode) == 0o600
            and inode_identity(opened) ==
                inode_identity(visible),
            "Unsafe RELEASE operation lock",
        )

        fcntl.flock(
            fd, fcntl.LOCK_EX | fcntl.LOCK_NB
        )

        backup_require(
            inode_identity(path.lstat()) ==
            inode_identity(opened),
            "RELEASE operation lock identity changed",
        )

        return fd

    except BaseException:
        os.close(fd)
        raise


def create_release_inhibit():
    path = (
        release_recovery_root()
        / "deploy/linux/maintenance-inhibit.py"
    )

    qualified_state_path(path.parent)

    info = path.lstat()

    backup_require(
        stat.S_ISREG(info.st_mode)
        and info.st_uid == 0
        and not (info.st_mode & 0o022)
        and path.resolve(strict=True) == path,
        "Untrusted RELEASE maintenance helper",
    )

    spec = importlib.util.spec_from_file_location(
        "release_maintenance_inhibitor", path
    )

    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    module.assert_operation_allowed(str(RELEASE_MAINTENANCE_ROOT))
    module.create_inhibit(
        str(RELEASE_MAINTENANCE_ROOT)
    )


def release_service_inventory(snapshot, require_ready=True):
    """Only an existing, healthy RELEASE service set is accepted."""
    result = {}

    roles = ("db", "backend", "frontend", "ingress")
    if snapshot.get('preview_worker') is True:
        roles += ('preview-worker',)
    for service in roles:
        ids = query([
            *compose_command(),
            "ps", "--all", "-q", service,
        ]).splitlines()

        backup_require(
            len(ids) == 1
            and re.fullmatch(
                r"[0-9a-f]{12,64}", ids[0]
            ) is not None,
            "Exactly one installed RELEASE service required",
        )

        item = only(
            query([
                *docker_command(), "inspect", ids[0],
            ], True),
            "installed RELEASE service",
        )

        labels = (
            item.get("Config", {}).get("Labels") or {}
        )

        state = item.get("State", {})
        cid = item.get("Id", "")

        backup_require(
            re.fullmatch(r"[0-9a-f]{64}", cid)
            and cid.startswith(ids[0])
            and labels.get(
                "com.docker.compose.project"
            ) == snapshot["project"]
            and labels.get(
                "com.docker.compose.service"
            ) == service
            and labels.get(
                "com.docker.compose.oneoff", ""
            ).lower() == "false",
            "RELEASE service identity mismatch",
        )

        if require_ready:
            backup_require(
                state.get("Running") is True
                and state.get("Restarting") is False
                and state.get("Paused") is False
                and state.get("Status") == "running",
                "RELEASE backup requires running services",
            )

            health = state.get("Health")

            backup_require(
                health is None
                or health.get("Status") == "healthy",
                "RELEASE service is not healthy",
            )

        result[service] = item

    backend = result["backend"]

    backup_require(
        backend.get("Id") == snapshot["container_id"]
        and backend.get("Image") == snapshot["image_id"],
        "RELEASE backend identity mismatch",
    )

    return result


def release_compose(*args):
    command=[*compose_command(),*args]
    if args and args[0] in ('stop','down'):
        from recovery_config import close_signed_active_site_edge_for_recovery
        close_signed_active_site_edge_for_recovery(os.environ)
    result = subprocess.run(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=900,
    )

    backup_require(
        result.returncode == 0,
        "RELEASE Compose operation failed",
    )


def release_backend_admission(snapshot, backend):
    """Verify the actual installed gate before opening maintenance."""
    mounts = backend.get("Mounts", [])

    expected = {
        "/run/homecloud/maintenance":
            str(RELEASE_MAINTENANCE_ROOT),
        "/run/homecloud/startup-gate.sh":
            str(
                release_recovery_root()
                / "deploy/linux/startup-gate.sh"
            ),
    }

    for target, source in expected.items():
        mount = only(
            [
                item for item in mounts
                if item.get("Destination") == target
            ],
            "qualified RELEASE gate mount",
        )

        backup_require(
            mount.get("Type") == "bind"
            and mount.get("Source") == source
            and mount.get("RW") is False,
            "RELEASE gate mount mismatch",
        )

    backup_require(
        backend.get("Config", {}).get("Entrypoint") ==
        [
            "sh",
            "/run/homecloud/startup-gate.sh",
            "backend",
        ],
        "RELEASE backend must use the qualified startup gate",
    )


def release_service_identities(inventory):
    return {
        name: (item["Id"], item["Image"])
        for name, item in inventory.items()
    }


def wait_release_services(snapshot, before, timeout=180):
    """Wait for the original service set, never recreate containers."""
    import time

    deadline = time.monotonic() + timeout
    pending = {
        "RELEASE backup requires running services",
        "RELEASE service is not healthy",
    }

    while time.monotonic() < deadline:
        try:
            after = release_service_inventory(snapshot)
        except StorageError as error:
            if str(error) not in pending:
                raise
        else:
            backup_require(
                release_service_identities(before)
                == release_service_identities(after),
                "RELEASE containers changed during restart",
            )
            checked_storage(snapshot)
            backup_require(
                time.monotonic() < deadline,
                "RELEASE service readiness deadline exceeded",
            )
            return after

        remaining = deadline - time.monotonic()
        if remaining > 0:
            time.sleep(min(2, remaining))

    raise StorageError(
        "RELEASE service readiness deadline exceeded"
    )


def restart_existing_services(snapshot, before=None):
    """Compatible with Compose versions without start --wait."""
    installed = release_service_inventory(snapshot, require_ready=False)
    if before is None:
        before = installed
    else:
        backup_require(
            release_service_identities(before) == release_service_identities(installed),
            "RELEASE containers changed before restart",
        )

    checked_storage(snapshot)

    release_compose(
        "start", *(["preview-worker"] if snapshot.get("preview_worker") else []), "backend", "frontend", "ingress",
    )

    return wait_release_services(snapshot, before)



CHECKPOINT_OPERATION_ATTR = 'user.homecloud.update-operation'


def checkpoint_marker_name(operation_id):
    backup_require(
        type(operation_id) is str
        and re.fullmatch(r'[a-f0-9]{64}', operation_id),
        'Invalid checkpoint operation identity',
    )
    return '.checkpoint-inhibit-' + operation_id


@contextmanager
def checkpoint_marker_directory():
    root = RELEASE_MAINTENANCE_ROOT
    qualified_state_path(root)

    fd = os.open(
        root,
        os.O_RDONLY | os.O_DIRECTORY
        | os.O_NOFOLLOW | os.O_CLOEXEC,
    )

    try:
        info = os.fstat(fd)

        backup_require(
            inode_identity(info) == inode_identity(root.lstat())
            and info.st_uid == BACKUP_STATE_UID
            and info.st_gid == BACKUP_STATE_GID
            and stat.S_IMODE(info.st_mode) == 0o711,
            'Unsafe checkpoint maintenance directory',
        )

        yield fd
    finally:
        os.close(fd)


def checkpoint_marker_stat(directory, name):
    try:
        return os.stat(
            name, dir_fd=directory, follow_symlinks=False,
        )
    except FileNotFoundError:
        return None


def verify_checkpoint_marker(
    directory, name, operation_id, identity, links,
):
    fd = os.open(
        name,
        os.O_RDONLY | os.O_NOFOLLOW
        | os.O_NONBLOCK | os.O_CLOEXEC,
        dir_fd=directory,
    )

    try:
        info = os.fstat(fd)

        backup_require(
            stat.S_ISREG(info.st_mode)
            and info.st_uid == BACKUP_STATE_UID
            and info.st_gid == BACKUP_STATE_GID
            and stat.S_IMODE(info.st_mode) == 0o600
            and info.st_nlink == links
            and list(inode_identity(info)) == identity,
            'Checkpoint marker identity mismatch',
        )

        try:
            token = os.getxattr(
                fd, CHECKPOINT_OPERATION_ATTR,
            )
        except OSError:
            raise StorageError(
                'Checkpoint marker has no verified owner'
            ) from None

        backup_require(
            token == operation_id.encode('ascii')
            and os.read(fd, len(MAINTENANCE_PAYLOAD) + 1)
                == MAINTENANCE_PAYLOAD,
            'Checkpoint marker belongs to another operation',
        )

        visible = checkpoint_marker_stat(directory, name)

        backup_require(
            visible is not None
            and inode_identity(visible) == inode_identity(info),
            'Checkpoint marker changed during verification',
        )
    finally:
        os.close(fd)


def prepare_checkpoint_marker(operation_id, persist_identity):
    """Publish only after durable operation and inode evidence."""

    pending = checkpoint_marker_name(operation_id)

    with checkpoint_marker_directory() as directory:
        backup_require(
            checkpoint_marker_stat(
                directory, MAINTENANCE_MARKER
            ) is None,
            'Foreign maintenance marker already exists',
        )

        fd = os.open(
            pending,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL
            | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o600,
            dir_fd=directory,
        )

        with os.fdopen(fd, 'wb') as stream:
            os.fchmod(stream.fileno(), 0o600)

            os.setxattr(
                stream.fileno(),
                CHECKPOINT_OPERATION_ATTR,
                operation_id.encode('ascii'),
            )

            stream.write(MAINTENANCE_PAYLOAD)
            stream.flush()
            os.fsync(stream.fileno())

            identity = list(
                inode_identity(os.fstat(stream.fileno()))
            )

        os.fsync(directory)

        verify_checkpoint_marker(
            directory, pending, operation_id, identity, 1,
        )

        # Journal must be durable before the public marker exists.
        persist_identity(identity)

        # Atomic no-replace publication on the same filesystem.
        os.link(
            pending, MAINTENANCE_MARKER,
            src_dir_fd=directory,
            dst_dir_fd=directory,
            follow_symlinks=False,
        )

        os.fsync(directory)

        os.unlink(pending, dir_fd=directory)
        os.fsync(directory)

        verify_checkpoint_marker(
            directory, MAINTENANCE_MARKER,
            operation_id, identity, 1,
        )

        return identity


def reconcile_checkpoint_marker(operation_id, identity):
    """Recover publication without adopting foreign maintenance."""

    pending = checkpoint_marker_name(operation_id)

    with checkpoint_marker_directory() as directory:
        public = checkpoint_marker_stat(
            directory, MAINTENANCE_MARKER,
        )
        staged = checkpoint_marker_stat(directory, pending)

        if public is not None:
            backup_require(
                identity is not None,
                'Unrecorded maintenance marker cannot be adopted',
            )

            links = 2 if staged is not None else 1

            verify_checkpoint_marker(
                directory, MAINTENANCE_MARKER,
                operation_id, identity, links,
            )

            if staged is not None:
                verify_checkpoint_marker(
                    directory, pending,
                    operation_id, identity, 2,
                )

                # Complete the interrupted publication.
                os.unlink(pending, dir_fd=directory)
                os.fsync(directory)

            verify_checkpoint_marker(
                directory, MAINTENANCE_MARKER,
                operation_id, identity, 1,
            )

            return True

        if staged is not None:
            if identity is None:
                # The initial durable intent reserves this random
                # private name before creating the prepared file.
                # A crash may precede writing its payload or xattr.
                backup_require(
                    stat.S_ISREG(staged.st_mode)
                    and staged.st_uid == BACKUP_STATE_UID
                    and staged.st_gid == BACKUP_STATE_GID
                    and stat.S_IMODE(staged.st_mode) == 0o600
                    and staged.st_nlink == 1,
                    'Unsafe unpublished checkpoint marker',
                )
            else:
                verify_checkpoint_marker(
                    directory, pending,
                    operation_id, identity, 1,
                )

            os.unlink(pending, dir_fd=directory)
            os.fsync(directory)

        # No published maintenance marker belonging to this operation.
        return False


def abort_release_backup(snapshot, operation_fd, marker_identity, expected_services, *, operation_id):
    """Reopen the original services after an interrupted, uncommitted capture."""
    state = RELEASE_MAINTENANCE_ROOT
    backup_require(
        not test_channel(snapshot.get('project'))
        and snapshot.get('type') == 'bind' and snapshot.get('target') == '/storage',
        'Update checkpoint recovery requires qualified bind storage',
    )
    verify_inherited_operation_lock(state / RELEASE_OPERATION_LOCK, operation_fd)
    assert_no_release_foreign_transaction()
    assert_no_restore_in_progress(state)
    checked_storage(snapshot)
    before = release_service_inventory(snapshot, require_ready=False)
    backup_require(
        {name: list(pair) for name, pair in release_service_identities(before).items()} == expected_services,
        'Original services changed during checkpoint capture',
    )
    release_backend_admission(snapshot, before['backend'])

    if reconcile_checkpoint_marker(operation_id, marker_identity):
        verify_backup_inhibitor(snapshot, before['backend'], expected_identity=marker_identity)
        # An interruption may have landed during stop, so finish the same stop
        # under the revalidated fence before checking for writers.
        release_compose('stop', '--timeout', '60', 'ingress', 'frontend', 'backend', *(['preview-worker'] if snapshot.get('preview_worker') else []))
        verify_backup_capture(snapshot, operation_fd, marker_identity)
        finish_backup_maintenance(snapshot, marker_identity)

    restart_existing_services(snapshot, before)


@contextmanager
def release_backup_operation_lock(environment=None):
    """Acquire a legacy lock or borrow a verified user recovery lock."""
    if environment is not None:
        verify_user_recovery_identity(environment)

        shared, _ = verify_user_recovery_locks(
            environment
        )

        yield shared
        return

    fd = acquire_release_operation_lock()

    try:
        yield fd
    finally:
        os.close(fd)



def check_ordinary_backup_pending(snapshot, approved, environment):
    """Repeat the signed SQL guard on the exact quiesced ordinary app DB."""
    from recovery_config import signed_recovery_source,verify_ordinary_append_retired

    _runtime, manifest = verify_user_recovery_identity(environment, include_manifest=True)
    root = user_recovery_runtime_root(environment)
    signed = signed_recovery_source(sys.modules[__name__],root,manifest,'scripts/recovery-pending.sql')
    append='nfs_append_sources' in approved['plan'].get('manual_nfs_reference',{})
    if append:verify_ordinary_append_retired(environment,approved)
    external_guard = b''
    if approved['intent']['external'] is not None:
        relative = 'deploy/user/update-db-checkpoint.py'
        verified = signed_recovery_source(sys.modules[__name__],root,manifest,relative)
        module = {'__name__':'homecloud_signed_ordinary_capture_replay','__file__':str(root/relative)}
        exec(compile(verified,str(root/relative),'exec'),module)
        external_guard = module.get('_ORDINARY_EXTERNAL_GUARD')
        backup_require(type(external_guard) is bytes and 0 < len(external_guard) <= 8192,
                       'ordinary capture cannot prove external deliveries settled')
        if append:
            append_guard=module.get('_ORDINARY_APPEND_GUARD')
            backup_require(type(append_guard) is bytes and 0<len(append_guard)<=8192,
                           'signed ordinary NFS append pending guard unavailable')
            external_guard+=append_guard
    result = subprocess.run(
        [*compose_command(),'--project-name',snapshot['project'],'exec','-T','db',
         'psql','-X','-v','ON_ERROR_STOP=1','-U','homecloud','-d','homecloud'],
        input=b'BEGIN READ ONLY;\n'+UPLOAD_PENDING_SCHEMA+signed+b'\n'+external_guard+b'COMMIT;\n',
        stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=120,check=False,
    )
    backup_require(result.returncode == 0,'ordinary capture pending upload or copy state refused')
    if append:verify_ordinary_append_retired(environment,approved)


def ordinary_reference_writer_scope(plan):
    wrappers = tuple(Path(clean_path(path)) for path in plan.get('manual_nfs_wrapper_paths',()))
    return {'reference_external_roots':wrappers} if wrappers else {}


def ordinary_backup_stream_proof(confirm, verify_pins, *, clock=time.monotonic):
    """Refresh costly signed/daemon/SQL proof without doing it per chunk.

    Every bounded read still proves currently visible pins/owned fences. The
    caller separately runs unpaced full checks at phase boundaries and
    before admitting any product or leaving the inhibited window.
    """
    next_check = None

    def pulse():
        nonlocal next_check
        verify_pins()
        if next_check is None or clock() >= next_check:
            confirm()
            next_check = clock() + 15.0

    return pulse


@contextmanager
def ordinary_backup_window(environment, approved, *, drain_handoff):
    """Fence exact writers for an ordinary capture, not an update checkpoint."""
    from recovery_config import load_ordinary_ssd_recovery_config, ordinary_recovery_commands
    from restore_storage import external_mount_id

    backup_require(callable(drain_handoff) and load_ordinary_ssd_recovery_config(
        environment,action='backup',generation=None) == approved,
        'ordinary backup maintenance authority refused')
    plan = approved['plan']
    upload = Path(clean_path(plan['upload_mount'])) / 'homecloud-upload'
    external = tuple(Path(clean_path(path)) for path in plan['manual_external_paths'])
    with ordinary_recovery_commands(environment,approved,action='backup',generation=None):
        backup_local_daemon()
        runtime_root = release_recovery_root()
        backup_require(runtime_root == Path(__file__).resolve().parent.parent,
                       'ordinary backup requires the active signed checkout')
        with release_backup_operation_lock(environment) as operation_fd:
            assert_no_release_foreign_transaction()
            snapshot = resolve_storage()
            root = Path(snapshot['source'])
            info = root.lstat()
            backup_require(not test_channel(snapshot['project'])
                           and (snapshot['project'],snapshot['source'],snapshot['target'],snapshot['type']) == (
                               approved['intent']['project'],approved['configuration']['HDD_STORAGE_DIR'],
                               '/storage','bind')
                           and root.resolve(strict=True) == root and stat.S_ISDIR(info.st_mode)
                           and info.st_uid == BACKUP_STORAGE_UID and stat.S_IMODE(info.st_mode) == 0o700
                           and list(inode_identity(info)) == snapshot['bind_identity'],
                           'ordinary backup storage target differs from signed authority')
            before = release_service_inventory(snapshot)
            release_backend_admission(snapshot,before['backend'])
            drain_handoff('before-intent')
            assert_no_release_foreign_transaction()
            create_release_inhibit()
            marker = RELEASE_MAINTENANCE_ROOT / MAINTENANCE_MARKER
            marker_id = list(inode_identity(marker.lstat()))
            verify_backup_inhibitor(snapshot,before['backend'],expected_identity=marker_id)
            drain_handoff('before-stop')
            release_compose('stop','--timeout','60','ingress','frontend','backend',
                            *(['preview-worker'] if snapshot.get('preview_worker') else []))

            def inhibited():
                checked_storage(snapshot)
                verify_backup_capture(snapshot,operation_fd,marker_id,upload_root=upload,external_roots=external,
                                      **ordinary_reference_writer_scope(plan))
                check_ordinary_backup_pending(snapshot,approved,environment)

            # Catch an absent/substituted owned writer fence before lending the
            # application storage descriptor to capture code.
            inhibited()
            permanent = os.open(root,os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            try:
                backup_fence(snapshot,permanent,acquire=True)
                with ordinary_ssd_writer_fence(environment,approved,operation_fd,action='backup',generation=None,
                                               verify_writer_inhibition=inhibited) as verify_ssd:
                    permanent_mount = external_mount_id(permanent)

                    def marker_signature():
                        info = marker.lstat()
                        return (info.st_dev,info.st_ino,info.st_uid,info.st_gid,info.st_mode,
                                info.st_nlink,info.st_size,info.st_mtime_ns,info.st_ctime_ns)

                    owned_marker = marker_signature()
                    backup_require(list(owned_marker[:2]) == marker_id,
                                   'ordinary backup maintenance marker changed')

                    def verify_pins():
                        backup_require(marker_signature() == owned_marker,
                                       'ordinary backup maintenance marker changed')
                        verify_upload_workspace_flock(permanent,root,mount_id=permanent_mount)
                        verify_ssd(full=False)

                    def confirm():
                        verify_pins()
                        backup_fence(snapshot,permanent,acquire=False)
                        return verify_ssd()

                    confirm()
                    drain_handoff('writers-fenced')
                    yield {'snapshot':snapshot,'confirm':confirm,'operation_fd':operation_fd,
                           'pulse':ordinary_backup_stream_proof(confirm,verify_pins)}
                    confirm()
            finally:
                os.close(permanent)
            # Errors leave the exact owned maintenance inhibitor in place. No
            # cleanup of a foreign restore receipt or restart on partial capture.
            inhibited()
            if 'nfs_append_sources' in plan.get('manual_nfs_reference',{}):
                def restart_append():
                    check_ordinary_backup_pending(snapshot,approved,environment)
                    drain_handoff('before-restart')
                finish_backup_maintenance(snapshot,marker_id,before_restart=restart_append)
            else:finish_backup_maintenance(snapshot,marker_id)
            restart_existing_services(snapshot,before)


@contextmanager
def release_backup_window(
    *, restart=True, before_stop=None, checkpoint_operation=None,
    upload_plan=None, drain_handoff=None,
):
    """Capture one immutable backup; never clear another operation's marker."""
    from recovery_config import require_legacy_recovery_intake
    require_legacy_recovery_intake(os.environ)
    backup_require(
        drain_handoff is None or (not restart and upload_plan is not None
                                   and callable(drain_handoff)),
        "SSD drain handoff requires an SSD update checkpoint",
    )
    backup_local_daemon()

    runtime_root = release_recovery_root()
    code_root = Path(__file__).resolve().parent.parent
    backup_require(
        code_root == runtime_root
        or (not restart and str(code_root) == os.environ.get('HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT')),
        'Wrong RELEASE checkout',
    )

    qualified_state_path(runtime_root)

    environment = (
        os.environ
        if verified_user_recovery_root() is not None
        else None
    )
    backup_require(
        restart or (environment is not None and environment.get('HOMECLOUD_UPDATE_CHECKPOINT_DIR')),
        'Leaving RELEASE writers stopped requires an update checkpoint',
    )

    with release_backup_operation_lock(environment) as operation_fd:
        assert_no_release_foreign_transaction()

        requested = (environment is not None
                     and 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' in environment)
        backup_require(requested == (upload_plan is not None),
                       'SSD backup window handoff mismatch')

        upload_root = None
        if upload_plan is not None:
            from recovery_config import qualify_user_upload_recovery_config
            backup_require(not restart and checkpoint_operation is not None,
                           'SSD requires a retained update checkpoint window')
            backup_require(
                qualify_user_upload_recovery_config(
                    environment, verify_physical=True) == upload_plan,
                'SSD physical authority changed before maintenance',
            )
            upload_root = Path(clean_path(upload_plan['upload_mount'])) / 'homecloud-upload'

        snapshot = resolve_storage()

        backup_require(
            not test_channel(snapshot.get("project"))
            and snapshot.get("type") == "bind"
            and snapshot.get("target") == "/storage",
            "Qualified RELEASE legacy bind storage required",
        )

        root = Path(snapshot["source"])

        info = root.lstat()

        backup_require(
            root.resolve(strict=True) == root
            and stat.S_ISDIR(info.st_mode)
            and info.st_uid == BACKUP_STORAGE_UID
            and stat.S_IMODE(info.st_mode) == 0o700
            and list(inode_identity(info)) ==
                snapshot.get("bind_identity"),
            "Unsafe RELEASE storage identity",
        )

        before = release_service_inventory(snapshot)

        release_backend_admission(
            snapshot, before["backend"]
        )

        if not restart:
            backup_require(
                checkpoint_operation is not None
                and before_stop is not None,
                'Update checkpoint requires durable operation identity',
            )

            checkpoint_marker_name(checkpoint_operation)
            assert_no_restore_in_progress(RELEASE_MAINTENANCE_ROOT)
            services = release_service_identities(before)

            if drain_handoff is not None:
                drain_handoff("before-intent")

            # Phase 1: intent is durable before creating any marker.
            before_stop(None, snapshot, services)

            # Phase 2: persist prepared inode before publication.
            marker_identity = prepare_checkpoint_marker(
                checkpoint_operation,
                lambda identity: before_stop(
                    identity, snapshot, services,
                ),
            )
        else:
            backup_require(
                checkpoint_operation is None,
                'Unexpected update checkpoint operation',
            )

            # Preserve the existing standalone Backup/Restore path.
            create_release_inhibit()

            marker = RELEASE_MAINTENANCE_ROOT / MAINTENANCE_MARKER
            marker_identity = list(
                inode_identity(marker.lstat())
            )

            if before_stop is not None:
                before_stop(
                    marker_identity, snapshot,
                    release_service_identities(before),
                )

        verify_backup_inhibitor(
            snapshot, before["backend"],
            expected_identity=marker_identity,
        )

        if drain_handoff is not None:
            drain_handoff("before-stop")

        # PostgreSQL remains running for pg_dump.
        release_compose(
            "stop", "--timeout", "60",
            "ingress", "frontend", "backend",
            *(["preview-worker"] if snapshot.get("preview_worker") else []),
        )

        checked_storage(snapshot)
        if upload_plan is None:
            verify_backup_writers(snapshot)
        else:
            backup_require(
                qualify_user_upload_recovery_config(
                    environment, verify_physical=True) == upload_plan,
                'SSD physical authority changed after stopping writers',
            )
            verify_backup_capture(snapshot, operation_fd, marker_identity,
                                  upload_root=upload_root)
            if drain_handoff is not None:
                drain_handoff("writers-fenced")

        # backup.sh owns the permanent storage flock; the SSD capture
        # primitive separately owns the upload workspace flock.
        window = {"operation_fd": operation_fd, "marker_identity": marker_identity}
        if upload_plan is not None:
            window["snapshot"] = snapshot
        yield window

        # Only the successful path reaches this completion.
        # It reacquires the root flock, verifies the journal,
        # checks writer absence, then clears this exact marker.
        if not restart:
            backup_require(
                reconcile_checkpoint_marker(
                    checkpoint_operation, marker_identity,
                ),
                'Owned checkpoint marker disappeared',
            )

        if upload_plan is not None:
            backup_require(
                qualify_user_upload_recovery_config(
                    environment, verify_physical=True) == upload_plan,
                'SSD physical authority changed at backup completion',
            )
            verify_backup_capture(snapshot, operation_fd, marker_identity,
                                  upload_root=upload_root)
            # Do not release maintenance or start writers. The SSD
            # rollback/cutover transaction owns the next admission.
            return

        finish_backup_maintenance(
            snapshot, marker_identity
        )

        # The updater owns the next service launch when it retains the window.
        if restart:
            restart_existing_services(snapshot, before)


def main():
    try:
        action = sys.argv[1] if len(sys.argv) > 1 else ''
        if action == 'resolve':
            snapshot = resolve_storage()
            values = {'RECOVERY_STORAGE_SNAPSHOT': json.dumps(snapshot, sort_keys=True), 'RECOVERY_STORAGE_CONTAINER': snapshot['container_id'], 'RECOVERY_STORAGE_TYPE': snapshot['type'], 'RECOVERY_STORAGE_SOURCE': snapshot['source'], 'RECOVERY_STORAGE_TARGET': snapshot['target'], 'STORAGE_VOLUME': snapshot['name']}
            for key, value in values.items():
                print('export %s=%s' % (key, shlex.quote(value)))
        elif action == 'restart-existing':
            snapshot = json.loads(
                os.environ['RECOVERY_STORAGE_SNAPSHOT']
            )
            restart_existing_services(snapshot)
        elif action == 'verify-offline-writers':
            backup_require(len(sys.argv) == 3, 'Invalid offline writer verification arguments')
            os.environ.update(load_config())
            backup_local_daemon()
            snapshot = resolve_storage()
            backup_require(
                test_channel(snapshot['project'])
                and snapshot['type'] == 'bind'
                and snapshot['target'] == '/storage'
                and snapshot['image_id'] == sys.argv[2],
                'Unqualified offline recovery storage',
            )
            checked_storage(snapshot)
            backend = verify_backup_writers(snapshot)
            verify_backup_inhibitor(snapshot, backend)
            print('OFFLINE_WRITERS_VERIFIED')
        elif action == 'complete-test-backup':
            if len(sys.argv) != 4:
                raise StorageError('invalid TEST completion arguments')

            os.environ.update(load_config())

            backup_local_daemon()

            backup_require(
                Path(__file__).resolve().parent.parent ==
                Path('/home/hs/homecloud-test'),
                'wrong TEST maintenance checkout',
            )

            install_fd = int(sys.argv[2])
            backup_require(
                install_fd >= 3,
                'invalid inherited install descriptor',
            )

            verify_test_install_lock(install_fd)

            marker_identity = read_test_backup_checkpoint(
                sys.argv[3]
            )

            finish_test_backup(
                resolve_storage(),
                marker_identity,
            )

            print('BACKUP_MAINTENANCE_COMPLETE')
        elif action in (
            'backup-fence-acquire', 'backup-fence-check'
        ):
            if len(sys.argv) != 2:
                raise StorageError('invalid backup fence arguments')
            snapshot = json.loads(
                os.environ['RECOVERY_STORAGE_SNAPSHOT']
            )
            marker_identity = json.loads(os.environ['HOMECLOUD_BACKUP_MARKER_IDENTITY'])
            options = {}
            if 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT' in os.environ:
                from recovery_config import qualify_user_upload_recovery_config
                plan = qualify_user_upload_recovery_config(
                    os.environ, verify_physical=True)
                options['upload_root'] = (
                    Path(clean_path(plan['upload_mount'])) / 'homecloud-upload')
            verify_backup_capture(snapshot, 8, marker_identity, **options)
            backup_fence(
                snapshot, 9,
                acquire=(action == 'backup-fence-acquire'),
            )
            verify_backup_capture(snapshot, 8, marker_identity, **options)
        elif action == 'verify-restore-share-policy':
            verify_restore_share_policy(
                Path(sys.argv[2]), sys.argv[3], json.loads(os.environ['RECOVERY_STORAGE_SNAPSHOT']),
            )
        elif action in ('check', 'run', 'image'):
            snapshot = json.loads(os.environ['RECOVERY_STORAGE_SNAPSHOT'])
            if action == 'check':
                checked_storage(snapshot)
            elif action == 'image':
                args = storage_command(snapshot, 'ro', sys.argv[2], ['true'])
                print(args[-2])
            else:
                # ro/rw OPTIONS -- IMAGE COMMAND...
                mode = sys.argv[2]
                separator = sys.argv.index('--', 3)
                args = storage_command(snapshot, mode, sys.argv[separator + 1], sys.argv[separator + 2:], sys.argv[3:separator])
                return subprocess.call(args)
        else:
            raise StorageError('unsupported storage helper action')
        return 0
    except (StorageError, ValueError, KeyError, IndexError, OSError):
        if action == 'verify-restore-share-policy':
            print('ERROR: backup share policy is incompatible or unverified', file=sys.stderr)
        else:
            print('ERROR: recovery storage identity validation failed; no storage helper started', file=sys.stderr)
        return 1

if __name__ == '__main__':
    sys.exit(main())
