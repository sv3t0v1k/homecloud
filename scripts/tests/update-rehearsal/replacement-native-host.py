#!/usr/bin/env python3
"""Boot only a fresh private KVM, then the same disposable OS without its old source."""
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
stock = runpy.run_path(str(HERE/'signed-guest-host.py'))
host = stock['host']
fixture = runpy.run_path(str(HERE/'replacement-fixture.py'))
need = fixture['need']
# Reviewed exact signed inputs only, enabled in a separate CI-only pin review.
# A public RELEASE authorization is not inferred from signed TEST.
APPROVED = {
    'test': {
        'channel': 'test',
        'tag': 'test-f05424e927726cdde366f95d5255c167cfa7ddc3',
        'commit': 'f05424e927726cdde366f95d5255c167cfa7ddc3',
        'manifest': 'db7b39fc7b5ec927b6b3e1b96012d527d3b7a3925f262dbb585159b8e7396468',
    },
    'release': {
        'channel': 'release',
        'tag': 'v1.0.7',
        'commit': '49fef12efbe8fd85328ef20402ca6393a6b4f600',
        'manifest': 'a514a5c8576f129c018879f02a337193e071267f86fd33730b080ebd94b36ac2',
    },
}
SIGNED_PRODUCT_FILES = (
    'deploy/user/update-worker.py','deploy/linux/preflight.py','deploy/linux/maintenance-inhibit.py',
    'scripts/backup-production.py','scripts/reconcile.py','scripts/recovery_config.py',
    'scripts/recovery_storage.py','scripts/restore_storage.py',
    'deploy/user/update-backup.py','deploy/user/update-db-checkpoint.py',
    'scripts/restore.sh','scripts/restore_maintenance.py',
)
TOOL_PATHS = ('replacement-fixture.py', 'replacement-stock-install.py',
              'replacement-first-boot.py', 'replacement-second-boot.py', 'replacement-verify-api.py',
              'replacement-cold-boot.py', 'test-external-replacement-native-move.py')


def pin(channel, *, approved=APPROVED):
    need(channel in ('test','release'), 'explicit replacement qualification channel required')
    record = approved.get(channel)
    need(type(record) is dict and set(record) == {'channel','tag','commit','manifest'}
         and record['channel'] == channel and type(record['commit']) is str
         and re.fullmatch(r'[a-f0-9]{40}',record['commit'])
         and type(record['manifest']) is str and re.fullmatch(r'[a-f0-9]{64}',record['manifest'])
         and type(record['tag']) is str and (record['tag'] == 'test-'+record['commit'] if channel == 'test'
             else re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+',record['tag'])),
         'reviewed exact signed replacement candidate not pinned; no guest starts')
    return dict(record)


def authorize(env, channel):
    host.guard(env)
    need(env.get('GITHUB_EVENT_NAME') == 'workflow_dispatch'
         and env.get('GITHUB_ACTOR') == env.get('GITHUB_TRIGGERING_ACTOR') == 'sv3t0v1k'
         and env.get('HC_REPLACEMENT_CHANNEL') == channel, 'owner-only protected replacement qualification')
    return pin(channel)


def verify_signed_candidate(target):
    for name in ('bootstrap.py','release-catalog.py'):
        relative, expected = stock['TOOL_PINS'][name]
        stock['private_regular'](REPO/relative, 4*1024**2, expected)
    command = '''
import json,runpy,sys
m=runpy.run_path(sys.argv[1])
channel,tag,commit,expected,files=sys.argv[2:]
fetch=m['real_fetch']
if channel=='test':
    public=m['trusted_test_public_key']()
    entry=m['catalogue_entry'](channel='test',test_public_der=public)
    base=m['CATALOG_BASE']+'test/'+commit+'/'
    lock,_=m['verify_test_lock'](fetch(base+'test-bundle.json'),fetch(base+'test-bundle.json.sig'),public,tag)
else:
    entry=m['catalogue_entry'](channel='release')
    base=m['RELEASES']+tag+'/'
    lock,_=m['verify_release_lock'](fetch(base+'release-lock.json'),fetch(base+'release-lock.json.sig'),tag)
if (entry.get('tag'),entry.get('manifestSha256'))!=(tag,expected) or (
        lock['commit'],lock['manifest_sha256'])!=(commit,expected) or any(
        lock['source_files'].get(name)!=digest for name,digest in json.loads(files).items()):
    raise SystemExit(1)
'''
    subprocess.run(['/usr/bin/python3','-IB','-c',command,str(REPO/'deploy/user/bootstrap.py'),
                    target['channel'],target['tag'],target['commit'],target['manifest'],
                    json.dumps({name:hashlib.sha256((REPO/name).read_bytes()).hexdigest() for name in SIGNED_PRODUCT_FILES})],
                   stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                   check=True,timeout=140)


def candidate_media(work, target, nonce):
    p = {'id':nonce,'host':'hc-ui-update-'+nonce,'mode':'external-replacement-capture','ssd':True,
         'source':target['commit'],'target':target['commit'],
         'disks':{role:str(uuid.uuid4()) for role in host.ROLES}}
    disk_uuids = {role:str(uuid.uuid4()) for role in fixture['ROLES']}
    tools = work/'tools'
    tools.mkdir(mode=0o700)
    for name in ('bootstrap.py','release-catalog.py'):
        relative, checksum = stock['TOOL_PINS'][name]
        stock['private_regular'](REPO/relative,4*1024**2,checksum)
        shutil.copyfile(REPO/relative,tools/name)
    compose = Path(os.environ['RUNNER_TEMP']).resolve(strict=True)/'hc-ui-qualified-compose'
    stock['private_regular'](compose,96*1024**2,stock['COMPOSE_SHA256'])
    shutil.copyfile(compose,tools/'docker-compose.bin')
    for role, identity in {**p['disks'],**disk_uuids}.items():
        path = work/(role+'.raw')
        with path.open('xb') as stream:
            stream.truncate((28 if role=='storage' else 16 if role in host.ROLES else 1)*1024**3)
        host.run('mkfs.ext4','-q','-F','-m','0','-U',identity,str(path))
    host.run('genisoimage','-quiet','-iso-level','3','-r','-J','-V','HCUITOOLS','-o',str(work/'tools.iso'),str(tools))
    source = {'guest.py': stock['GUEST_PIN'], 'merge-evidence.py': stock['MERGE_PIN'],
              'install-a-diagnostics.py': stock['DIAGNOSTICS_PIN'], **dict.fromkeys(TOOL_PATHS)}
    records = [
        {'path':'/etc/hc-fixture.json','permissions':'0600','content':json.dumps(p)},
        {'path':'/etc/hc-replacement-disks.json','permissions':'0600','content':json.dumps(disk_uuids)},
        {'path':'/etc/hc-replacement-pin.json','permissions':'0600','content':json.dumps(target)},
    ]
    for name, checksum in source.items():
        path=(REPO/'deploy/linux' if name=='test-external-replacement-native-move.py' else HERE)/name
        stock['private_regular'](path,256*1024,checksum)
        records.append({'path':'/opt/hc-fixture/'+name,'permissions':'0600','content':path.read_text()})
    config = {'hostname':p['host'],'preserve_hostname':False,'disable_root':True,'ssh_pwauth':False,'users':[],
              'package_update':True,'packages':['ca-certificates','openssl','python3-pexpect','git','sudo',
                  'docker.io','docker-compose-v2','age','e2fsprogs','strace'],
              'write_files':records,'runcmd':[['/usr/bin/python3','-IB','/opt/hc-fixture/replacement-stock-install.py']],
              'power_state':{'mode':'poweroff','delay':'now','timeout':30,'condition':True}}
    (work/'user-data').write_text('#cloud-config\n'+json.dumps(config))
    (work/'meta-data').write_text(f"instance-id: {p['host']}\nlocal-hostname: {p['host']}\n")
    host.run('cloud-localds',str(work/'seed.img'),str(work/'user-data'),str(work/'meta-data'))


def accept(line, nonce, target, phase):
    event = stock['ev'](line)
    if event.get('phase') == 'STOP':
        reason=event.get('stage')
        need(set(event) in ({'phase','stage'},{'phase','stage','worker_phase'},{'phase','stage','resume_failure'}) and type(reason) is str
             and re.fullmatch('[A-Z_]{1,32}',reason), 'invalid disposable refusal receipt')
        if phase=='capture':
            need(reason in fixture['CAPTURE_STOP_STAGES'], 'invalid disposable capture refusal stage')
        worker = event.get('worker_phase')
        if worker is not None:
            need(phase in ('replace','resume') and reason in ('INTERRUPT','ROLL_FORWARD','REPEAT')
                 and type(worker) is str and re.fullmatch('[A-Z_]{1,32}',worker),
                 'invalid native worker refusal phase')
        suffix = ' '+worker if worker else ''
        if 'resume_failure' in event:
            closed = event['resume_failure']
            need(phase == 'resume' and fixture['valid_resume_failure'](reason,closed),
                 'invalid disposable resume refusal details')
            suffix = f" {closed['check']} {closed['reason']}"
            if 'exit' in closed:
                suffix += f" {closed['exit']}"
        raise ValueError(f'disposable replacement stopped at {phase}: {reason}'+suffix)
    shared = {'phase','fixture_id','manifest_sha256','channel'}
    need((event.get('fixture_id'),event.get('manifest_sha256'),event.get('channel')) ==
         (nonce,target['manifest'],target['channel']), 'disposable replacement evidence differs from signed candidate')
    if phase == 'capture':
        need(set(event) == shared|{'same_source_restore','native_move_smoke'} and event['phase'] == 'CAPTURE_VERIFIED'
             and event['same_source_restore'] is True and event['native_move_smoke'] is True,
             'expected native signed capture, MOVE smoke and same-source restore proof')
    elif phase == 'replace':
        need(set(event)==shared|{'mixed_profile_overlay','inhibitor_retained'}
             and event['phase']=='REPLACEMENT_MIXED_FENCED' and event['mixed_profile_overlay'] is True
             and event['inhibitor_retained'] is True,'expected actual mixed publication and durable inhibitor')
    else:
        need(phase=='resume' and set(event) == shared|{'files','registry_markers','repeat_terminal',
                                                       'interrupted_roll_forward','cold_boot_verified'}
             and event['phase'] == 'REPLACEMENT_API_VERIFIED'
             and type(event['files']) is int and 1 <= event['files'] <= 16
             and type(event['registry_markers']) is int and 2 <= event['registry_markers'] <= 16
             and all(event[key] is True for key in ('repeat_terminal','interrupted_roll_forward','cold_boot_verified')),
             'expected verified cold native replacement and API receipt')
    return event


QEMU_STDERR_LIMIT = 8192


class QemuStderrTail:
    """Drain a nonblocking pipe without retaining unbounded QEMU output."""
    def __init__(self, fd):
        self.fd = fd
        self.data = b''
        self.truncated = False
        self.eof = False
        os.set_blocking(fd, False)

    def drain_ready(self):
        if self.eof:
            return
        # Bound each drain so continuous stderr cannot prevent receipt/time checks.
        for _ in range(32):
            try:
                chunk = os.read(self.fd, QEMU_STDERR_LIMIT)
            except BlockingIOError:
                return
            if not chunk:
                self.eof = True
                return
            overflow = len(self.data)+len(chunk)-QEMU_STDERR_LIMIT
            if overflow > 0:
                self.truncated = True
                self.data = self.data[overflow:]
            self.data += chunk


KVM_ERRNO_NAMES = {
    # Stable C-locale strerror strings; never use the original text as output.
    b'No such file or directory': 'ENOENT',
    b'Permission denied': 'EACCES',
    b'Operation not permitted': 'EPERM',
    b'No such device': 'ENODEV',
    b'No such device or address': 'ENXIO',
    b'Device or resource busy': 'EBUSY',
    b'Resource temporarily unavailable': 'EAGAIN',
    b'Cannot allocate memory': 'ENOMEM',
    b'Invalid argument': 'EINVAL',
    b'Inappropriate ioctl for device': 'ENOTTY',
    b'Input/output error': 'EIO',
    b'Function not implemented': 'ENOSYS',
    b'Operation not supported': 'EOPNOTSUPP',
    b'No space left on device': 'ENOSPC',
    b'Too many open files': 'EMFILE',
    b'Too many open files in system': 'ENFILE',
    b'Bad file descriptor': 'EBADF',
    b'Interrupted system call': 'EINTR',
}


def kvm_init_category(message, preceding):
    """Match QEMU's wrapper to the immediately preceding KVM init report."""
    name = KVM_ERRNO_NAMES.get(message)
    if name is None:
        return 'KVM_INIT_UNKNOWN'
    open_prefix = b'Could not access KVM kernel module: '
    create_prefix = b'ioctl(KVM_CREATE_VM) failed: '
    if preceding.startswith(open_prefix):
        return 'KVM_DEVICE_OPEN_'+name if preceding == open_prefix+message else 'UNKNOWN'
    if preceding.startswith(create_prefix):
        number = str(getattr(errno,name)).encode('ascii')
        return 'KVM_CREATE_VM_'+name if preceding == create_prefix+number+b' '+message else 'UNKNOWN'
    if preceding == b'kvm version too old':
        return 'KVM_API_VERSION_'+name
    if preceding == b'kvm version not supported':
        return 'KVM_API_VERSION_EINVAL' if name == 'EINVAL' else 'UNKNOWN'
    return 'KVM_INIT_'+name


def qemu_exit_category(tail, *, truncated=False):
    """Report one fixed matching category without forwarding QEMU text."""
    if not tail:
        return 'NO_STDERR'
    if truncated:
        tail = tail.partition(b'\n')[2]  # Omit an untrusted, possibly partial line.
    prefix = b'qemu-system-x86_64: '
    kvm_prefix = b'failed to initialize kvm: '
    lines = tail.splitlines()
    for index in reversed(range(len(lines))):
        line = lines[index]
        if not line.startswith(prefix):
            continue
        detail = line[len(prefix):]
        if detail == b'invalid accelerator kvm':
            return 'KVM_ACCELERATOR_INVALID'
        if detail.startswith(kvm_prefix):
            preceding = lines[index-1].removeprefix(prefix) if index else b''
            return kvm_init_category(detail[len(kvm_prefix):],preceding)
        if detail.startswith(b'-netdev '):
            return 'NETWORK_INIT'
        if detail.endswith((b'Failed to get "write" lock', b'Failed to get shared "write" lock')):
            return 'LOCK'
        for suffix, category in (
            (b'No such file or directory', 'FILE_MISSING'),
            (b'Permission denied', 'PERMISSION_DENIED'),
            (b'No space left on device', 'NO_SPACE'),
            (b'Resource temporarily unavailable', 'RESOURCE_UNAVAILABLE'),
            (b'Device or resource busy', 'RESOURCE_UNAVAILABLE'),
            (b'Cannot allocate memory', 'MEMORY'),
        ):
            if detail == suffix or detail.endswith(b': '+suffix):
                return category
        if detail.startswith(b'-drive '):
            return 'BLOCK_INIT'
        if detail.startswith(b'-device '):
            return 'DEVICE_INIT'
    return 'UNKNOWN'


KVM_DEVICE = '/dev/kvm'
KVM_PHASES = ('capture','replace','resume')
KVM_WORKFLOW_REF = 'sv3t0v1k/homecloud/.github/workflows/test-signed-native-replacement.yml@refs/heads/main'


def hosted_kvm_uid():
    uid = os.getuid()
    need(sys.platform == 'linux' and uid > 0 and os.geteuid() == uid,
         'requires unprivileged nested KVM; no live fallback')
    return uid


def kvm_device_identity(device):
    # Linux registers KVM as misc character device 10:232.
    need(stat.S_ISCHR(device.st_mode) and device.st_uid == 0
         and (os.major(device.st_rdev),os.minor(device.st_rdev)) == (10,232),
         'hosted KVM device identity mismatch')
    return (device.st_dev,device.st_ino,device.st_rdev)


def visible_kvm_identity():
    directory = os.lstat('/dev')
    need(stat.S_ISDIR(directory.st_mode) and directory.st_uid == 0 and not (directory.st_mode & 0o022),
         'hosted KVM device directory is not protected')
    return kvm_device_identity(os.lstat(KVM_DEVICE))


def try_kvm_open(identity):
    # Only an errno from open itself, never from validation/close, can trigger ACL repair.
    try:
        fd = os.open(KVM_DEVICE,os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC)
    except OSError as error:
        return errno.errorcode.get(error.errno,'UNKNOWN')
    try:
        need(kvm_device_identity(os.fstat(fd)) == identity,'hosted KVM device changed during open')
    finally:
        os.close(fd)
    return None


def require_kvm_access(target, phase, runner_uid):
    need(phase in KVM_PHASES and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
         and os.environ.get('GITHUB_WORKFLOW_REF') == KVM_WORKFLOW_REF
         and hosted_kvm_uid() == runner_uid and authorize(os.environ,target['channel']) == target,
         'hosted KVM prelaunch authority differs')
    identity = visible_kvm_identity()
    denied = try_kvm_open(identity)
    if denied is None:
        return
    need(denied == 'EACCES',f'hosted KVM prelaunch {phase}: {denied}')
    need(visible_kvm_identity() == identity,'hosted KVM device changed before ACL refresh')
    # Only extend this runner UID's entry. Do not recalculate an existing mask
    # or change other principals. A restrictive mask must fail the next open.
    try:
        subprocess.run(['/usr/bin/sudo','-n','--','/usr/bin/setfacl','--no-mask','-m',
                        f'u:{runner_uid}:rw-','--',KVM_DEVICE],
                       stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                       check=True,timeout=10)
    except (OSError,subprocess.SubprocessError):
        raise ValueError(f'hosted KVM prelaunch {phase}: ACL_APPLY_FAILED') from None
    need(visible_kvm_identity() == identity,'hosted KVM device changed after ACL refresh')
    denied = try_kvm_open(identity)
    need(denied is None,f'hosted KVM prelaunch {phase}: ACL_REFRESH_{denied}')
    print(f'HC_NATIVE_KVM_ACCESS phase={phase} acl_refreshed=true',flush=True)


def boot(work, nonce, target, phase, *, runner_uid):
    event_file = work/'events'
    need(not os.path.lexists(event_file),'stale private KVM port receipt')
    command = fixture['qemu_args'](work,nonce,phase)
    command += ['-drive',f'if=none,id=tools,format=raw,file={work}/tools.iso,readonly=on',
                '-device','scsi-cd,bus=scsi.0,drive=tools']
    require_kvm_access(target,phase,runner_uid)
    # Do not log guest serial or QEMU stderr. Drain the latter locally into
    # a bounded in-memory tail while preserving the original exit/receipt gate.
    task=subprocess.Popen(command,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
                          stderr=subprocess.PIPE,bufsize=0,env={**os.environ,'LC_ALL':'C'})
    try:
        with task.stderr, selectors.DefaultSelector() as ready:
            diagnostics = QemuStderrTail(task.stderr.fileno())
            ready.register(diagnostics.fd,selectors.EVENT_READ)
            until=time.monotonic()+(100*60 if phase=='capture' else 50*60)
            while True:
                # After observing exit, inspect the final serial bytes, not a
                # snapshot from before QEMU finished writing the receipt.
                status = task.poll()
                diagnostics.drain_ready()
                result = None
                if event_file.is_file():
                    raw = event_file.read_bytes()
                    need(len(raw) <= 4096,'oversized disposable replacement receipt')
                    if raw.endswith(b'\n'):
                        lines = raw.splitlines()
                        need(len(lines) == 1,'duplicate disposable replacement receipt')
                        result = accept(lines[0],nonce,target,phase)
                if status is not None:
                    if status != 0:
                        category = (qemu_exit_category(diagnostics.data,truncated=diagnostics.truncated)
                                    if diagnostics.eof else 'UNKNOWN')
                        raise ValueError(f'disposable guest exited at {phase}: QEMU_NONZERO_EXIT {status} {category}')
                    need(result is not None,f'disposable guest exited at {phase}: CLEAN_EXIT_NO_RECEIPT')
                    os.replace(event_file,work/('evidence-'+phase+'.json'))
                    print('HC_NATIVE_REPLACEMENT '+json.dumps(result,sort_keys=True),flush=True)
                    return
                remaining = until-time.monotonic()
                need(remaining>0,'disposable replacement timed out; no live fallback')
                if diagnostics.eof:
                    time.sleep(min(2,remaining))
                else:
                    ready.select(min(2,remaining))
    finally:
        if task.poll() is None:
            task.terminate()
            try:
                task.wait(timeout=10)
            except subprocess.TimeoutExpired:
                task.kill()
                task.wait(timeout=10)


def main(channel):
    target=authorize(os.environ,channel)
    runner_uid = hosted_kvm_uid()
    verify_signed_candidate(target)
    root=Path(os.environ['RUNNER_TEMP']).resolve(strict=True)
    need(shutil.disk_usage(root).free>=11*1024**3,'disposable replacement needs 11 GiB free')
    need(stock['host_available_memory'](Path('/proc/meminfo').read_text(),Path('/proc/self/cgroup').read_text(),
                                        Path('/sys/fs/cgroup'))>=10*1024**3,'disposable replacement memory unavailable')
    def cancel(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM,cancel)
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='hc-native-replacement-',dir=root) as folder:
        work=Path(folder)
        nonce=secrets.token_hex(6)
        host.image(work)
        candidate_media(work,target,nonce)
        for phase in KVM_PHASES:
            boot(work,nonce,target,phase,runner_uid=runner_uid)
    print('NATIVE_SIGNED_REPLACEMENT_API_VERIFIED_NOT_UI_UPDATE',flush=True)


if __name__ == '__main__':
    try:
        need(len(sys.argv)==2,'choose one signed qualification channel')
        main(sys.argv[1])
    except (ValueError,OSError,subprocess.SubprocessError,KeyboardInterrupt) as error:
        # Never output child stderr, root credentials, URLs, source paths or manifests.
        print('STOP: '+(str(error) if isinstance(error,ValueError) else type(error).__name__),file=sys.stderr)
        sys.exit(1)
