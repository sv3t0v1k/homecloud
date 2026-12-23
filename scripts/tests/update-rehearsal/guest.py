#!/usr/bin/env python3
"""Signed TEST rehearsal guest. Runs only inside the designated disposable KVM."""
import contextlib
from datetime import datetime
import hashlib
import http.server
import json
import os
import re
import runpy
import secrets
import socket
import ssl
import stat
import subprocess as sp
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import uuid
from pathlib import Path

MERGE = SimpleNamespace(**runpy.run_path(str(Path(__file__).with_name('merge-evidence.py'))))
INSTALL = SimpleNamespace(**runpy.run_path(str(Path(__file__).with_name('install-a-diagnostics.py'))))
PIN = {
    'bootstrap.py': '1f9bc85a796d74d0d5eadc7a82e7d7be3caf024883335612ccfeae1fb72aa66f',
    'release-catalog.py': '02b5ce09df6123277ca6c1e5f37505254e2a82e1b23681f2c3adc9f7c7537284',
    'browser.cjs': 'b3afbe4707815045ae3709953a21957aa873a7b910e9e47599912e63aa18c45a',
    'signed-update-file-canary.cjs': '8bbedcbde16440132370ccae62851c20b402b6828a7071ff7c349f1953ff56b9',
    'observe-source.cjs': 'fb28a440e1f4fd079b562779b9c67a8eeb99e09adee227a9e4d13737363c9c8a',
    'host-probe.py': '76b48a7bbc795957ba1dd23f270a6c3c227c036fa5cc9e27a5e8414967aa1e3e',
}
REF_A = '/var/lib/hc-rehearsal/reference-a'
REF = '/var/lib/hc-rehearsal/reference'
BASE = Path('/var/lib/hc-rehearsal')
TOOL = Path('/mnt/hc-tools')
COMPOSE_VERSION = '5.8.1'
COMPOSE_SHA256 = '723f62efe9dfb25a6833a3ec11ebb559caf666d05d901d86cb7e3c0c074895c0'
COMPOSE_PLUGIN = Path('/usr/local/lib/docker/cli-plugins/docker-compose')
USER = 'hcbrowser'
FIXTURE_HTTPS_PORT = 8443
REPLACEMENT_MODE = 'external-replacement-capture'
FIXTURE_HOSTS_FILE = Path('/etc/hosts')
PROBE = '/usr/local/libexec/homecloud-ui-update-status'
NEXT_TEST_PERMIT = Path('/run/homecloud-ui-update-next-test-install.json')
INSTALL_PERMIT = Path('/run/homecloud-ui-update-historical-install.json')
RELEASE_PERMIT = Path('/run/homecloud-ui-update-release-install.json')
REPORT = '/dev/virtio-ports/hc.status'
STAGE = 'GUARD'
FILE_CANARY_PASS = 'STOCK_FILE_CONTINUITY_VERIFIED'
FILE_FAILURES = {'FILE_CANARY_SOURCE_FAILED': 0, 'FILE_CANARY_TARGET_FAILED': 1}


class FileCheckFailure(Exception):
    def __init__(self, kind, submissions):
        super().__init__('stock file continuity refused')
        self.kind, self.submissions = kind, submissions


def require(ok, message):
    if not ok:
        raise ValueError(message)


def validate_plan(p):
    require(set(p) == {'id', 'host', 'mode', 'source', 'target', 'disks', 'ssd'}, 'plan schema')
    require(type(p['id']) is str and re.fullmatch(r'[0-9a-f]{12}', p['id'])
            and p['host'] == 'hc-ui-update-' + p['id'], 'fixture name')
    require(p['mode'] in ('host-only', 'signed-ui', 'install-a-only', *MERGE.HISTORICAL_MODES, MERGE.RELEASE_MODE, MERGE.NEXT_TEST_MODE, REPLACEMENT_MODE)
            and type(p['ssd']) is bool, 'mode')
    historical_install = p['mode'] == MERGE.HISTORICAL_INSTALL_MODE
    if p['mode'] == REPLACEMENT_MODE:
        require(p['ssd'] and type(p['source']) is str and re.fullmatch(r'[a-f0-9]{40}', p['source'])
                and p['target'] == p['source'], 'replacement exact signed candidate identity required')
    elif p['mode'] == MERGE.NEXT_TEST_MODE:
        require(p['source'] == MERGE.PUBLISHED_A and p['ssd']
                and p['target'] == MERGE.approved_next_test_target()['commit'],
                'wrong next signed TEST pair')
    elif p['mode'] == MERGE.RELEASE_MODE:
        require(p['source'] == MERGE.RELEASE_BASELINE_COMMIT and p['target'] == MERGE.approved_release_target()['commit'] and p['ssd'],
                'wrong historical RELEASE pair')
    else:
        require(p['target'] == (MERGE.PUBLISHED_B if historical_install else MERGE.B_HEAD)
                and (not historical_install or p['ssd']) and
                (p['source'] is None if p['mode'] == 'host-only' else p['source'] == MERGE.PUBLISHED_A),
                'wrong fixed PR pair or actual source merge')
    disks = p['disks']
    require(set(disks) == {'db', 'storage', 'upload'} and len(set(disks.values())) == 3, 'disk plan')
    require(all(str(uuid.UUID(v, version=4)) == v for v in disks.values()), 'not unique v4 disks')


def assert_vm(p, virt, name, serial):
    validate_plan(p)
    require(virt in ('kvm', 'qemu') and name == p['host'] and serial == 'hc-' + p['id'],
            'not the disposable KVM guest')


def cmd(*args, **kw):
    return sp.run(args, check=True, stdout=sp.PIPE, stderr=sp.PIPE, timeout=kw.pop('timeout',180), **kw).stdout


def txt(*args, **kw):
    return cmd(*args, **kw).decode().strip()


def emit(phase, **data):
    with open(REPORT, 'w') as stream:
        print(json.dumps({'phase': phase, **data}, separators=(',', ':')), file=stream, flush=True)


def device_serial(p, k):
    return 'HC' + p['id'] + {'db': 'D', 'storage': 'H', 'upload': 'S'}[k]


def mountpoint(k):
    return '/mnt/hc-' + k


def mount_private_disk(p, k):
    # The host formats only freshly created regular images, never a guest block device.
    raw = Path('/dev/disk/by-uuid') / p['disks'][k]
    dev = str(raw.resolve(strict=True))
    require(stat.S_ISBLK(os.stat(dev).st_mode), 'not a guest block disk')
    row, = json.loads(cmd('lsblk', '-dJ', '-o', 'TYPE,SERIAL,FSTYPE,UUID,MOUNTPOINTS', dev))['blockdevices']
    require((row['type'], row['serial'], row['fstype'], row['uuid'])
            == ('disk', device_serial(p, k), 'ext4', p['disks'][k])
            and not any(row['mountpoints']), 'nonfixture or mounted disk')
    path = Path(mountpoint(k))
    path.mkdir(exist_ok=False)
    cmd('mount', '-o', 'nodev,nosuid', dev, str(path))
    require(txt('findmnt', '-n', '-o', 'UUID', '-M', str(path)) == p['disks'][k], 'mount identity')


def fixture_domain(p):
    require(type(p.get('id')) is str and re.fullmatch(r'[0-9a-f]{12}',p['id'])
            and p.get('host') == 'hc-ui-update-'+p['id'], 'wrong disposable DNS identity')
    return p['host']+'.example.test'


def fixture_origin(p):
    return f'https://{fixture_domain(p)}:{FIXTURE_HTTPS_PORT}'


def fixture_hosts_append(data, domain):
    require(type(data) is bytes and 0 < len(data) <= 65536
            and type(domain) is str and re.fullmatch(r'hc-ui-update-[0-9a-f]{12}\.example\.test',domain),
            'invalid disposable hosts data')
    name = domain.encode('ascii')
    for line in data.splitlines():
        fields = line.partition(b'#')[0].split()
        require(all(alias.lower().rstrip(b'.') != name for alias in fields[1:]),
                'existing disposable DNS alias')
    return (b'' if data.endswith(b'\n') else b'\n') + b'127.0.0.1 ' + name + b'\n'


def configure_fixture_origin(p):
    if p['mode'] == 'host-only':
        return
    require(p['mode'] in ('install-a-only','signed-ui',*MERGE.HISTORICAL_MODES,MERGE.RELEASE_MODE,MERGE.NEXT_TEST_MODE,REPLACEMENT_MODE) and os.geteuid() == 0,
            'not a fresh disposable installer')
    domain = fixture_domain(p)
    fd = os.open(FIXTURE_HOSTS_FILE, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd,'r+b',buffering=0) as hosts:
        info = os.fstat(hosts.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == info.st_gid == 0
                and info.st_nlink == 1 and not (info.st_mode & 0o022)
                and 0 < info.st_size <= 65536, 'unsafe guest hosts file')
        data = hosts.read(65537)
        require(len(data) == info.st_size,'guest hosts changed')
        tail = fixture_hosts_append(data,domain)
        require(hosts.write(tail) == len(tail),'guest hosts mapping incomplete')
        os.fsync(hosts.fileno())
    addresses = socket.getaddrinfo(domain,None,family=socket.AF_UNSPEC,type=socket.SOCK_STREAM)
    require(addresses and all(x[0] == socket.AF_INET and x[4][0] == '127.0.0.1' for x in addresses),
            'guest resolver did not pin the disposable API origin to IPv4 loopback')


def answers(p, images):
    release_mode = p['mode'] == MERGE.RELEASE_MODE
    root = '/opt/' + p['host']
    d = p['disks']
    return {
        'project_name': p['host'], 'project_root': root + '/repo', 'install_root': root,
        'public_host': fixture_domain(p), 'public_bind_ip': '127.0.0.1',
        'https_port': FIXTURE_HTTPS_PORT, 'http_port': 8080,
        'update_channel': 'release' if release_mode else 'test', 'backend_image': images['backend'], 'frontend_image': images['frontend'],
        'postgres_uid': 70, 'postgres_gid': 70, 'backend_uid': 1001, 'backend_gid': 65533,
        'tls_cert_dir': root + '/.runtime/tls', 'acme_webroot_dir': root + '/.runtime/acme',
        'ingress_subnet': '172.29.0.0/24', 'ingress_proxy_ip': '172.29.0.10',
        'backend_proxy_subnet': '172.30.0.0/24', 'frontend_proxy_ip': '172.30.0.10',
        'layout': {'mode': 'two-disk', 'db_dir': mountpoint('db') + '/postgres',
                   'db_mount': mountpoint('db'), 'db_uuid': d['db'], 'db_serial': device_serial(p,'db'),
                   'storage_dir': mountpoint('storage') + '/files', 'storage_mount': mountpoint('storage'),
                   'storage_uuid': d['storage'], 'storage_serial': device_serial(p,'storage')},
    }


def digest(value):
    return type(value) is str and re.fullmatch(r'[a-f0-9]{64}', value)


def source_id(info, lock, source, *, channel='test'):
    tag = MERGE.RELEASE_BASELINE_TAG if channel == 'release' else 'test-'+source
    require(info['tag'] == lock['tag'] == tag and lock['commit'] == source
            and lock.get('channel','release') == channel and digest(lock['manifest_sha256']),
            'official bootstrap did not fetch the exact historical source')
    return lock['manifest_sha256']


def installed_source(proof, ident, source, *, release_tag=None):
    lock = proof['installed']
    channel, tag, form = ('test','test-'+source,'homecloud-test-bundle-v1') if release_tag is None else (
        'release',release_tag,'homecloud-ci-candidate-v1')
    require(lock['format'] == form and lock['repository'] == 'sv3t0v1k/homecloud'
            and lock.get('channel','release') == channel and lock['commit'] == source and lock['tag'] == tag
            and lock['manifest_sha256'] == ident, 'source changed')


def receipt(proof, ident, now, source, *, release_tag=None):
    installed_source(proof, ident, source,release_tag=release_tag)
    candidate = proof.get('candidate')
    if not candidate:
        return None
    require(candidate['format'] == 'homecloud-release-candidate-v1' and candidate['channel'] == ('test' if release_tag is None else 'release')
            and candidate['installedManifestSha256'] == ident, 'wrong discovery receipt')
    if type(candidate.get('expiresAt')) is not int or not now < candidate['expiresAt'] <= now + 305:
        return None
    return candidate


def read_offer(proof, ident, now, source, target, *, source_tag=None, target_tag=None):
    x = receipt(proof, ident, now, source,release_tag=source_tag)
    if not x or x['status'] != 'available':
        return None
    offer = x['available']
    require(offer['version'] == (target_tag or 'test-'+target) and offer['gitSha'] == target
            and digest(offer['manifestSha256']) and offer['manifestSha256'] != ident, 'unapproved genuine offer')
    return offer['manifestSha256']


def read_current(proof, ident, now, source):
    x = receipt(proof, ident, now, source)
    require(not x or x['status'] != 'available', 'candidate offered before baseline gate')
    return bool(x and x['status'] == 'current' and x['available'] is None and proof['receipt'] is None)


def browser_cmd(args, *, pem=None, chrome=True, **kw):
    extra = []
    if pem:
        extra += ['NODE_EXTRA_CA_CERTS=' + str(pem)]
    if chrome:
        extra += ['HOMECLOUD_CHROMIUM_BIN=' + (BASE/'chromium-path').read_text().strip()]
    return cmd(
        'runuser', '-u', USER, '--', 'env', '-i', 'HOME=/home/' + USER, 'PATH=/usr/bin:/bin',
        'PLAYWRIGHT_BROWSERS_PATH=/opt/hc-browser/browsers',
        'HOMECLOUD_PLAYWRIGHT_MODULE=/opt/hc-browser/node_modules/playwright', *extra, *args, **kw,
    )


class BrowserFailure(Exception):
    """Fixed diagnostic only; callers never serialize an exception buffer."""
    def __init__(self, phase, kind):
        super().__init__('browser preflight refused')
        self.phase, self.kind = phase, kind


# Codes are generated exclusively by the small local Node loopback probe below.
BROWSER_EXIT = {
    31: ('CHROMIUM_LAUNCH', 'COMMAND_FAILED'),
    32: ('CHROMIUM_LAUNCH', 'SANDBOX_REFUSED'),
    33: ('CHROMIUM_LAUNCH', 'MISSING_RUNTIME'),
    34: ('CHROMIUM_CONTEXT', 'COMMAND_FAILED'),
    35: ('HTTPS_RELAY', 'TLS_REJECTED'),
    36: ('HTTPS_RELAY', 'COMMAND_FAILED'),
    37: ('HTTPS_BODY', 'RESPONSE_MISMATCH'),
    38: ('CHROMIUM_CLEANUP', 'COMMAND_FAILED'),
    40: ('NATIVE_HTTPS', 'TLS_REJECTED'),
    41: ('NATIVE_HTTPS', 'COMMAND_FAILED'),
    42: ('NATIVE_HTTPS', 'TIMEOUT'),
    43: ('NATIVE_RESPONSE', 'RESPONSE_MISMATCH'),
    44: ('ROUTE_FETCH', 'TLS_REJECTED'),
    45: ('ROUTE_FETCH', 'COMMAND_FAILED'),
    46: ('ROUTE_FETCH', 'TIMEOUT'),
    47: ('ROUTE_FETCH', 'RESPONSE_MISMATCH'),
    48: ('ROUTE_FULFILL', 'COMMAND_FAILED'),
    49: ('RELAY_GOTO_BEFORE_ROUTE', 'COMMAND_FAILED'),
    50: ('RELAY_GOTO_AFTER_FULFILL', 'COMMAND_FAILED'),
    51: ('RELAY_GOTO_BEFORE_ROUTE', 'TIMEOUT'),
    52: ('RELAY_GOTO_AFTER_FULFILL', 'TIMEOUT'),
    53: ('RELAY_RESPONSE', 'RESPONSE_MISMATCH'),
    54: ('PROBE_ORIGIN', 'ASSERTION_FAILED'),
    55: ('NATIVE_RESPONSE', 'COMMAND_FAILED'),
    56: ('RELAY_RESPONSE', 'COMMAND_FAILED'),
    57: ('RELAY_GOTO_DURING_ROUTE', 'COMMAND_FAILED'),
    58: ('RELAY_GOTO_DURING_ROUTE', 'TIMEOUT'),
}


@contextlib.contextmanager
def browser_phase(phase):
    try:
        yield
    except BrowserFailure:
        raise
    except Exception as error:
        if isinstance(error, sp.CalledProcessError):
            if phase == 'CHROMIUM_PROBE' and error.returncode in BROWSER_EXIT:
                raise BrowserFailure(*BROWSER_EXIT[error.returncode]) from None
            kind = 'COMMAND_FAILED'
        elif isinstance(error, sp.TimeoutExpired):
            kind = 'TIMEOUT'
        elif isinstance(error, FileNotFoundError):
            kind = 'MISSING_FILE'
        elif isinstance(error, PermissionError):
            kind = 'PERMISSION_DENIED'
        elif isinstance(error, OSError):
            kind = 'IO_ERROR'
        elif isinstance(error, ValueError):
            kind = 'ASSERTION_FAILED'
        else:
            kind = 'UNEXPECTED'
        raise BrowserFailure(phase, kind) from None


def browser_event(error):
    return {'stage': 'BROWSER_SETUP', 'browserPhase': error.phase, 'kind': error.kind}


BROWSER_PROBE = r"""
const {chromium}=require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE);
function knownTLS(e) {
  return /DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|ERR_CERT_|self.signed certificate|unable to verify the first certificate/i.test(String(e && e.message));
}
const timedOut = e => /TimeoutError|timed?\s*out|Timeout .*exceeded/i.test(String(e && (e.name + ' ' + e.message)));
const abort = r => r.abort().catch(()=>{});
const sameGet = (r,url) => r.url()===url && r.method()==='GET' && !r.redirectedFrom();
const respMatches = (x,url) => x && x.status()===200 && x.url()===url;
const desiredBody = 'private fixture';

// Establish a same-origin document without using the local server. Then require an
// actual native Chromium request to the synthetic HTTPS server with its NSS peer.
async function nativeHTTPS(b,url) {
  const seed=new URL('/fixture-probe-origin',url).href;
  let p, certRefusal=false;
  try {
    p=await b.newPage({serviceWorkers:'block'});
    p.on('requestfailed',r=>{
      if(r.url()===url && knownTLS({message:r.failure()?.errorText})) certRefusal=true;
    });
    await p.route('**/*', r=>{
      const q=r.request();
      if(sameGet(q,seed)&&q.isNavigationRequest())
        return r.fulfill({status:200,contentType:'text/html',body:'<!doctype html><title>Local probe</title>'}).catch(()=>abort(r));
      if(sameGet(q,url)&&!q.isNavigationRequest()) return r.continue().catch(()=>abort(r));
      return abort(r);
    });
  } catch { return 34; }
  try {
    if(!respMatches(await p.goto(seed,{timeout:10000}),seed)) return 41;
    const r=await p.evaluate(async href=>{
      let x;
      try {
        x=await fetch(href,{redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(10000)});
      } catch(e) { return {failed:true,timeout:e?.name==='TimeoutError'}; }
      try { return {status:x.status,url:x.url,body:await x.text()}; }
      catch { return {bodyFailed:true}; }
    },url);
    if(r.failed) return certRefusal?40:r.timeout?42:41;
    if(r.bodyFailed) return 55;
    return r.status===200 && r.url===url && r.body===desiredBody ? 0 : 43;
  } catch(e) { return certRefusal || knownTLS(e) ? 40 : timedOut(e) ? 42 : 41; }
}

async function relayHTTPS(b,url) {
  let p, pending, stage='before', failed=0;
  try {
    p=await b.newPage({serviceWorkers:'block'});
    await p.route('**/*',r=>{
      const q=r.request();
      if(!sameGet(q,url)||!q.isNavigationRequest()||stage!=='before') return abort(r);
      stage='during';
      pending=(async()=>{
        let response;
        try {
          response=await r.fetch({maxRedirects:0,timeout:10000});
          if(!respMatches(response,url)) { failed=47; return abort(r); }
        } catch(e) { failed=knownTLS(e)?44:timedOut(e)?46:45; return abort(r); }
        try { await r.fulfill({response}); }
        catch { failed=48; return abort(r); }
        stage='after';
      })();
      return pending;
    });
  } catch { return 34; }
  let x;
  try { x=await p.goto(url,{timeout:16000,waitUntil:'domcontentloaded'}); }
  catch(e) {
    return failed || (stage==='before' ? (timedOut(e)?51:49)
      : stage==='after' ? (timedOut(e)?52:50) : (timedOut(e)?58:57));
  }
  // Browser navigation may report DOM ready before the fulfill acknowledgement reaches Node.
  if(stage==='during' && pending) {
    let timer;
    try {
      const settled=await Promise.race([pending.then(()=>true),new Promise(r=>{timer=setTimeout(()=>r(false),1500);})]);
      if(!settled) return 58;
    } finally { clearTimeout(timer); }
  }
  if(failed) return failed;
  if(stage!=='after' || !respMatches(x,url)) return 53;
  try { return (await x.text())===desiredBody ? 0 : 53; } catch { return 56; }
}

(async()=>{
  let url;
  try {
    if(!/^https:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(process.argv[1])) { process.exitCode=54; return; }
    url=new URL(process.argv[1]);
    if(!url.port) { process.exitCode=54; return; }
  } catch { process.exitCode=54; return; }
  let browser;
  try {
    browser=await chromium.launch({executablePath:process.env.HOMECLOUD_CHROMIUM_BIN,chromiumSandbox:true});
  } catch(e) {
    const m=String(e && e.message);
    if (/error while loading shared libraries|cannot open shared object file|Host system is missing dependencies/i.test(m)) process.exitCode=33;
    else if (/No usable sandbox|Failed to move to new namespace|Failed to unshare|sandbox.*userns.*Operation not permitted/i.test(m)) process.exitCode=32;
    else process.exitCode=31;
    return;
  }
  try {
    const native=await nativeHTTPS(browser,url.href);
    const relay=await relayHTTPS(browser,url.href);
    // Keep the original relay as the primary diagnostic if both checks fail.
    process.exitCode=relay || native;
  } finally {
    try { await browser.close(); } catch { if (!process.exitCode) process.exitCode=38; }
  }
})().catch(()=>{if(!process.exitCode) process.exitCode=31;});
"""


class ProbeHTTPServer(http.server.ThreadingHTTPServer):
    """Do not perform TLS in the accepting loop; each peer has a bounded handshake."""
    daemon_threads = True
    block_on_close = False

    def __init__(self, context, handler, *, deadline=5):
        self.context, self.deadline = context, deadline
        super().__init__(('127.0.0.1', 0), handler)

    def finish_request(self, request, address):
        request.settimeout(self.deadline)
        try:
            with self.context.wrap_socket(request, server_side=True) as peer:
                super().finish_request(peer, address)
        except (ssl.SSLError, TimeoutError, ConnectionError):
            # A stalled or untrusted peer cannot block or disclose anything to the next peer.
            pass


def setup_browser():
    app = Path('/opt/hc-browser')
    with browser_phase('ARCHIVE_EXTRACT'):
        app.mkdir()
        cmd('tar', '-xzf', str(TOOL/'browser.tar.gz'), '-C', str(app), '--no-same-owner')
    with browser_phase('USER_CREATE'):
        cmd('useradd', '--create-home', '--shell', '/usr/sbin/nologin', USER)
    with browser_phase('NODE_PROBE'):
        exe = browser_cmd([app/'node','-p',
                           'require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE).chromium.executablePath()'],
                          chrome=False).decode().strip()
    with browser_phase('BINARY_PATH'):
        binary = Path(exe).resolve(strict=True)
        require((app/'browsers') in binary.parents and binary.stat().st_uid == 0
                and not binary.stat().st_mode & 0o022, 'untrusted browser path')
        (BASE/'chromium-path').write_text(str(binary))
    # Keep the existing per-binary Ubuntu userns policy and Chromium sandbox.
    with browser_phase('APPARMOR_LOAD'):
        restriction = Path('/proc/sys/kernel/apparmor_restrict_unprivileged_userns')
        if restriction.exists() and restriction.read_text().strip() == '1':
            require(re.fullmatch(r'[/a-zA-Z0-9._-]+', str(binary)), 'unsafe AppArmor path')
            profile = Path('/etc/apparmor.d/hc-disposable-chromium')
            require(not profile.exists(), 'profile already exists')
            profile.write_text('abi <abi/4.0>,\ninclude <tunables/global>\nprofile hc-disposable-chromium '
                               + str(binary) + ' flags=(unconfined) {\n  userns,\n}\n')
            cmd('apparmor_parser', '-a', str(profile))
    nss = '/home/' + USER + '/.pki/nssdb'
    with browser_phase('NSS_DB_CREATE'):
        Path(nss).mkdir(parents=True, mode=0o700)
        cmd('chown', '-R', USER+':'+USER, '/home/'+USER+'/.pki')
        browser_cmd(['certutil','-N','--empty-password','-d','sql:'+nss])

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def do_GET(self):
            self.send_response(200)
            self.send_header('Content-Type','text/plain')
            self.end_headers()
            self.wfile.write(b'private fixture')

    with tempfile.TemporaryDirectory(dir='/run') as private:
        pem = BASE/'host-preflight.crt'
        key = Path(private)/'key'
        with browser_phase('LOOPBACK_CERT'):
            cmd('openssl','req','-x509','-newkey','rsa:2048','-sha256','-nodes','-days','1',
                '-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1',
                '-keyout',str(key),'-out',str(pem))
        with browser_phase('LOOPBACK_HTTPS'):
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.load_cert_chain(str(pem),str(key))
            server = ProbeHTTPServer(ctx, Handler)
            worker = threading.Thread(target=server.serve_forever,daemon=True)
            worker.start()
        imported = failed = False
        try:
            with browser_phase('NSS_TRUST'):
                browser_cmd(['certutil','-A','-t','P,,','-n','fixture-preflight','-i',str(pem),'-d','sql:'+nss])
                imported = True
            with browser_phase('CHROMIUM_PROBE'):
                browser_cmd([app/'node','-e',BROWSER_PROBE,
                             'https://127.0.0.1:'+str(server.server_port)],pem=pem,timeout=80)
        except BrowserFailure:
            failed = True
            raise
        finally:
            # Do not let a secondary cleanup error erase the original stage.
            try:
                with browser_phase('LOOPBACK_CLEANUP'):
                    server.shutdown()
                    server.server_close()
                    worker.join(timeout=10)
                    require(not worker.is_alive(), 'loopback thread did not terminate')
                if imported:
                    with browser_phase('NSS_CLEANUP'):
                        browser_cmd(['certutil','-D','-n','fixture-preflight','-d','sql:'+nss])
                with browser_phase('LOOPBACK_CLEANUP'):
                    pem.unlink()
            except BrowserFailure:
                if not failed:
                    raise


def has_exact_compose(path):
    if not path.is_file() or path.is_symlink() or not (0 < path.stat().st_size <= 96*1024**2):
        return False
    with path.open('rb') as binary:
        return hashlib.file_digest(binary,'sha256').hexdigest() == COMPOSE_SHA256


def select_install_compose(p):
    # The browser-only preflight still uses Ubuntu's apt Compose. A stock install
    # requires the exact project-qualified normalization of explicit bind flags.
    if p['mode'] == 'host-only':
        return
    require(p['mode'] in ('install-a-only','signed-ui',*MERGE.HISTORICAL_MODES,MERGE.RELEASE_MODE,MERGE.NEXT_TEST_MODE,REPLACEMENT_MODE),'invalid Compose fixture mode')
    source = TOOL/'docker-compose.bin'
    require(has_exact_compose(source) and not os.path.lexists(COMPOSE_PLUGIN),
            'missing pinned Compose or nonfresh plugin path')
    cmd('install','-D','-m','0755',str(source),str(COMPOSE_PLUGIN))
    require(has_exact_compose(COMPOSE_PLUGIN),'installed Compose hash mismatch')
    # Installer uses a dedicated empty Docker config at generation time. Check
    # the system plugin through the same CLI boundary without writing to it.
    with tempfile.TemporaryDirectory(prefix='hc-compose-check-',dir='/run') as clean:
        argv = ['docker','--config',clean,'--host','unix:///var/run/docker.sock']
        env = {'HOME':'/root','PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LANG':'C.UTF-8'}
        plugins = json.loads(txt(*argv,'info','--format','{{json .ClientInfo.Plugins}}',env=env))
        chosen = [item for item in plugins if item.get('Name') == 'compose']
        require(len(chosen)==1 and chosen[0].get('Path')==str(COMPOSE_PLUGIN)
                and txt(*argv,'compose','version','--short',env=env).removeprefix('v')==COMPOSE_VERSION,
                'Docker did not select the pinned Compose system plugin')


def verify_tools():
    for key, expected in PIN.items():
        require(hashlib.sha256((TOOL/key).read_bytes()).hexdigest() == expected, 'wrong trusted fixture tool')


def official_entry():
    # Same immutable bootstrap and embedded TEST trust as the actual installer; no alternate URL or key.
    code = """import json,runpy,sys
m=runpy.run_path(sys.argv[1])
print(json.dumps(m['catalogue_entry'](channel='test', test_public_der=m['trusted_test_public_key']())))"""
    x = json.loads(cmd('/usr/bin/python3','-I','-B','-c',code,str(TOOL/'bootstrap.py'),timeout=60))
    require(re.fullmatch(r'test-[a-f0-9]{40}',x['tag']) and digest(x['manifestSha256']),
            'invalid official entry')
    return x


def checked_guest_memory(raw):
    wanted = {'MemTotal':7*1024**3, 'MemAvailable':2*1024**3}
    seen = {}
    for line in raw.splitlines():
        m = re.fullmatch(r'(MemTotal|MemAvailable):\s+([0-9]+)\s+kB', line)
        if m:
            require(m[1] not in seen,'duplicate guest memory counter')
            seen[m[1]] = int(m[2])*1024
    require(set(seen)==set(wanted),'guest memory counters unavailable')
    if not all(seen[k]>=v for k,v in wanted.items()):
        raise INSTALL.InstallFailure('GUEST_MEMORY','MEMORY_INSUFFICIENT')


def published_b_entry():
    entry = official_entry()
    require(entry['tag'] == 'test-'+MERGE.PUBLISHED_B and
            entry['manifestSha256'] == MERGE.PUBLISHED_B_MANIFEST and
            MERGE.test_tip(Path(REF)) == MERGE.PUBLISHED_B,
            'fixed signed TEST B is not current')
    return entry


def verify_published_b_bundle():
    # Independently confirm the exact immutable manifest using the stock
    # bootstrap and its existing TEST trust. The actual worker still stages it.
    code = "import runpy,sys\n" + "\n".join((
        "m=runpy.run_path(sys.argv[1])",
        "tag,ident=sys.argv[2:]",
        "base=m['CATALOG_BASE']+'test/'+tag[5:]+'/'",
        "fetch=m['real_fetch']",
        "lock,_=m['verify_test_lock'](fetch(base+'test-bundle.json'),fetch(base+'test-bundle.json.sig'),m['trusted_test_public_key'](),tag)",
        "if lock['manifest_sha256'] != ident: raise SystemExit(1)",
    ))
    cmd('/usr/bin/python3','-I','-B','-c',code,str(TOOL/'bootstrap.py'),
        'test-'+MERGE.PUBLISHED_B,MERGE.PUBLISHED_B_MANIFEST,timeout=60)


def historical_fetch_command(p):
    validate_plan(p)
    require(p['mode'] in (*MERGE.HISTORICAL_MODES,MERGE.NEXT_TEST_MODE) and p['ssd'], 'historic signed fixture only')
    code = """import json,runpy,sys
m=runpy.run_path(sys.argv[1])
print(json.dumps(m['fetch_signed_test'](sys.argv[2],sys.argv[4],m['trusted_test_public_key'](),expected_identity=sys.argv[3])))"""
    destination = str(Path('/opt')/p['host']/'repo')
    return ('/usr/bin/python3','-I','-B','-c',code,str(TOOL/'bootstrap.py'),
            'test-'+MERGE.PUBLISHED_A,MERGE.PUBLISHED_A_MANIFEST,destination)


def release_source_command(p):
    validate_plan(p)
    require(p['mode'] == MERGE.RELEASE_MODE, 'explicit RELEASE UI fixture required')
    code = "import json,runpy,sys\n" + "\n".join((
        "m=runpy.run_path(sys.argv[1])",
        "print(json.dumps(m['fetch_signed'](sys.argv[2],sys.argv[4],expected_identity=sys.argv[3],require_upgrade=True)))",
    ))
    return ('/usr/bin/python3','-I','-B','-c',code,str(TOOL/'bootstrap.py'),
            MERGE.RELEASE_BASELINE_TAG,MERGE.RELEASE_BASELINE_MANIFEST,str(Path('/opt')/p['host']/'repo'))


def already_published_source(p):
    if p['mode'] == MERGE.NEXT_TEST_MODE:
        next_test_entry()
        return MERGE.PUBLISHED_A_MANIFEST
    if p['mode'] == MERGE.RELEASE_MODE:
        MERGE.verify_official_release_target(TOOL/'bootstrap.py')
        return MERGE.RELEASE_BASELINE_MANIFEST
    require(p['mode'] in ('install-a-only','signed-ui',*MERGE.HISTORICAL_MODES) and p['source'] == MERGE.PUBLISHED_A,
            'exact published A required')
    if p['mode'] in MERGE.HISTORICAL_MODES:
        published_b_entry()
        return MERGE.PUBLISHED_A_MANIFEST
    e = official_entry()
    require(e['tag'] == 'test-' + MERGE.PUBLISHED_A
            and e['manifestSha256'] == MERGE.PUBLISHED_A_MANIFEST
            and MERGE.test_tip(Path(REF_A)) == MERGE.PUBLISHED_A,
            'exact published A or current protected TEST is unavailable')
    if p['mode'] == 'signed-ui':
        require(MERGE.pull('B') is None, 'approved B merged before A installation')
    return e['manifestSha256']


def install_source(p, expected, *, replacement_pin=None):
    require((p['mode']==REPLACEMENT_MODE) == (replacement_pin is not None),
            'replacement candidate needs the dedicated guarded installer')
    if replacement_pin is not None:
        validate_plan(p)
        # Only the independently guarded disposable replacement launcher uses
        # this selection. The stock bootstrap remains the only trust authority.
        require(p['mode'] == REPLACEMENT_MODE and p['ssd']
                and type(replacement_pin) is dict
                and set(replacement_pin) == {'channel','tag','commit','manifest'}
                and replacement_pin['channel'] in ('test','release')
                and digest(replacement_pin['manifest']) and replacement_pin['manifest'] == expected
                and re.fullmatch(r'[a-f0-9]{40}',replacement_pin['commit'])
                and p['source'] == p['target'] == replacement_pin['commit']
                and (replacement_pin['tag'] == 'test-'+replacement_pin['commit']
                     if replacement_pin['channel'] == 'test'
                     else re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+',replacement_pin['tag'])),
                'replacement installer does not have exact signed fixture inputs')
    with INSTALL.phase('GUEST_MEMORY'):
        checked_guest_memory(Path('/proc/meminfo').read_text())
    root = Path('/opt')/p['host']
    repo = root/'repo'
    def bootstrap(*args):
        return json.loads(cmd('/usr/bin/python3','-I','-B',str(TOOL/'bootstrap.py'),*args,timeout=420))
    channel = ('release' if p['mode'] == MERGE.RELEASE_MODE else 'test') if replacement_pin is None else replacement_pin['channel']
    with INSTALL.phase('FETCH'):
        root.mkdir(mode=0o755)
        if replacement_pin is not None:
            code = ("import json,runpy,sys\n"
                    "b=runpy.run_path(sys.argv[1]); channel,tag,manifest,dest=sys.argv[2:]\n"
                    "out=b['fetch_signed_test'](tag,dest,b['trusted_test_public_key'](),expected_identity=manifest) if channel=='test' "
                    "else b['fetch_signed'](tag,dest,expected_identity=manifest,require_upgrade=True)\n"
                    "print(json.dumps(out))")
            info = json.loads(cmd('/usr/bin/python3','-I','-B','-c',code,str(TOOL/'bootstrap.py'),
                                  channel,replacement_pin['tag'],expected,str(repo),timeout=420))
        elif channel == 'release':
            info = json.loads(cmd(*release_source_command(p),timeout=420))
        elif p['mode'] in (*MERGE.HISTORICAL_MODES,MERGE.NEXT_TEST_MODE):
            info = json.loads(cmd(*historical_fetch_command(p),timeout=420))
        else:
            info = bootstrap('fetch','--latest-test','--dest',str(repo))
    with INSTALL.phase('VERIFY_LOCAL'):
        require(info == bootstrap('verify-local','--channel',channel,'--repo-dir',str(repo)),
                'source not verifiable')
    with INSTALL.phase('SIGNATURE_LOCK'):
        lock = json.loads((repo/'.homecloud-release/release-lock.json').read_bytes())
        if replacement_pin is None:
            ident = source_id(info,lock,p['source'],channel=channel)
        else:
            require((lock['tag'],info['tag'],lock['commit'],lock.get('channel','release')) ==
                    (replacement_pin['tag'],replacement_pin['tag'],replacement_pin['commit'],channel),
                    'signed replacement source differs between discovery and exact fetch')
            ident = lock['manifest_sha256']
        require(ident == expected,'official source changed between discovery and fetch')
    with INSTALL.phase('ANSWERS'):
        cfg = BASE/'answers.json'
        cfg.touch(mode=0o600,exist_ok=False)
        install_answers = answers(p,info['images'])
        if replacement_pin is not None:
            install_answers['update_channel'] = channel
        cfg.write_text(json.dumps(install_answers))
        args = [str(repo/'deploy/user/install.sh'),'--root',str(root),'--name',p['host'],
                '--channel',channel,'--defaults','--answers',str(cfg)]
        if p['ssd']:
            args += ['--enable-upload-ssd',mountpoint('upload'),p['disks']['upload'],
                     device_serial(p,'upload'),str(10*1024**3),'10000']
        pwd = 'Hc1!' + secrets.token_urlsafe(27)
    capture = INSTALL.Capture()
    installer_start = int(time.time())
    with INSTALL.phase('PTY_START',capture):
        from pexpect import EOF, spawn
        terminal = spawn('/bin/sh',args,encoding='utf-8',timeout=1200,echo=False,
                         env={'HOME':'/root','PATH':'/usr/sbin:/usr/bin:/sbin:/bin','TERM':'dumb','LANG':'C.UTF-8'})
        terminal.logfile = None
        terminal.logfile_read = capture
    failed = True
    try:
        prompts = [
            ('PROMPT_EMAIL','Email администратора:',p['host']+'@example.test'),
            ('PROMPT_NAME','Имя администратора [Administrator]:','Fixture'),
            ('PROMPT_PASSWORD','New administrator password:',pwd),
            ('PROMPT_REPEAT','Repeat administrator password:',pwd),
        ]
        for stage,prompt,answer in prompts:
            with INSTALL.phase(stage,capture):
                terminal.expect_exact(prompt)
                terminal.sendline(answer)
        with INSTALL.phase('INSTALLER_EXIT',capture):
            terminal.expect(EOF)
            terminal.close()
            require(terminal.exitstatus == 0,'stock installer failed')
        failed = False
    except INSTALL.InstallFailure as error:
        if INSTALL.needs_runtime(error):
            error.started_at = installer_start
            try:
                # Read only actual stock shell exit; never report termination
                # by our cleanup as the inner Compose process's return code.
                if not terminal.isalive():
                    error.stock_exit = terminal.exitstatus
            except Exception:
                pass
        raise
    finally:
        try:
            with INSTALL.phase('INSTALLER_EXIT',capture):
                if terminal.isalive():terminal.close(force=True)
        except INSTALL.InstallFailure:
            if not failed:raise
    for stage,unit in (('WORKER_PATH','homecloud-user-update.path'),
                       ('WORKER_ARCHIVE_TIMER','homecloud-user-update-archive.timer')):
        with INSTALL.phase(stage,capture):
            require(txt('systemctl','is-active',unit) == 'active','worker not armed')
    return ident, pwd


class ClosedUiFailure(Exception):
    def __init__(self, details):
        super().__init__('signed browser refused')
        self.details = details


def closed_ui_refusal(error, mode, *, historical=False, release_fixture=False, next_test=False):
    if (mode not in ('install','observe') or error.returncode not in (1,77)
            or type(error.output) is not bytes or not 0 < len(error.output) <= 4096):
        return None
    try:
        report = json.loads(error.output, object_pairs_hook=MERGE.no_duplicates)
    except (UnicodeError, ValueError, RecursionError):
        return None
    if type(report) is not dict or (report.get('result'),report.get('channel'),report.get('mode')) != (
            'FAILED' if error.returncode == 1 else 'NOT_RUN','release' if release_fixture else 'test',mode):
        return None
    phase, kind, count, ack = (report.get(key) for key in ('phase','error','submissions','queueAcknowledged'))
    if (type(phase) is not str or phase not in MERGE.UPDATE_UI_PHASES or type(count) is not int
            or count not in ((0,) if mode == 'observe' else (0,1)) or type(ack) is not bool or ack and count != 1):
        return None
    # Post-install evidence is independently emitted by the guest, never by browser stdout.
    if phase == 'post_install_evidence' or (type(kind) is str and kind in MERGE.POST_INSTALL_EVIDENCE_CODES):
        return None
    if ('releaseFixture' in report) != release_fixture or (release_fixture and report['releaseFixture'] is not True):
        return None
    if ('nextTestFixture' in report) != next_test or (next_test and report['nextTestFixture'] is not True):
        return None
    if historical or release_fixture or next_test:
        if mode != 'install' or (historical != (report.get('historicalInstall') is True)):
            return None
        if type(kind) is str and kind in FILE_FAILURES and (phase,count,ack) != (
                ('file_canary_target',1,True) if kind == 'FILE_CANARY_TARGET_FAILED' else ('file_canary_source',0,False)):
            return None
    elif 'historicalInstall' in report:
        return None
    closed = (phase, kind if type(kind) is str and kind in MERGE.UPDATE_UI_CODES else 'OTHER', count, ack)
    if 'workerFailure' in report:
        worker = report['workerFailure']
        if (mode != 'install' or (phase,kind,count,ack) != ('await_host_terminal','HOST_REFUSED_UPDATE',1,True)
                or not MERGE.worker_refusal(worker)):
            return None
        return (*closed,worker)
    return closed


def run_browser(plan, script, pwd, timeout):
    out = BASE/(script+'.json')
    out.write_text(json.dumps(plan))
    out.chmod(0o644)
    historical = plan.get('historicalInstall') is True
    release_fixture = plan.get('releaseFixture') is True
    next_test = plan.get('nextTestFixture') is True
    try:
        raw = browser_cmd(['/opt/hc-browser/node',str(TOOL/script),str(out)],
                          input=(pwd+'\n').encode(),pem=BASE/'fixture.crt',timeout=timeout)
        if historical or release_fixture or next_test:
            require(type(raw) is bytes and 0 < len(raw) <= 4096,'invalid historical browser report size')
            return json.loads(raw,object_pairs_hook=MERGE.no_duplicates)
        return json.loads(raw)
    except sp.CalledProcessError as error:
        # Never pass raw stdout/stderr. Preserve the two existing file-continuity failure types.
        if not historical and not next_test and script == 'browser.cjs' and error.returncode == 1 and isinstance(error.output, bytes) and 0 < len(error.output) <= 4096:
            try:
                report = json.loads(error.output)
            except (ValueError, RecursionError):
                report = None
            if type(report) is dict:
                kind, submissions = report.get('error'), report.get('submissions')
                if ((report.get('result'), report.get('channel'), report.get('mode')) == ('FAILED','test','install')
                        and type(kind) is str and kind in FILE_FAILURES and type(submissions) is int
                        and submissions == FILE_FAILURES[kind]):
                    raise FileCheckFailure(kind, submissions) from None
        if script == 'browser.cjs' and (plan.get('channel') == 'test' or release_fixture):
            closed = closed_ui_refusal(error,plan.get('mode'),historical=historical,release_fixture=release_fixture,next_test=next_test)
            if closed is not None:
                raise ClosedUiFailure(closed) from None
        raise


def await_candidate(proof, ident, a, b, timeout, *, source_tag=None, target_tag=None):
    global STAGE
    deadline = time.monotonic()+timeout
    last = 'MISSING'
    while time.monotonic() < deadline:
        STAGE = 'SIGNED_PROBE'
        observed = proof()
        STAGE = 'SIGNED_RECEIPT'
        candidate = read_offer(observed,ident,time.time(),a,b,source_tag=source_tag,target_tag=target_tag)
        if candidate:
            return candidate
        raw = observed.get('candidate')
        if not raw:
            last = 'MISSING'
        elif not receipt(observed,ident,time.time(),a,release_tag=source_tag):
            last = 'STALE'
        else:
            last = {'current':'CURRENT','check_unavailable':'UNAVAILABLE'}.get(raw['status'],'OTHER')
        time.sleep(15)
    STAGE = 'OFFER_TIMEOUT_'+last
    raise ValueError('official candidate unavailable')


def observe_published_b(readonly, ident, pwd, proof):
    global STAGE
    a, b = readonly['baseline']['commit'], MERGE.PUBLISHED_B
    dest = await_candidate(proof,ident,a,b,12*60)
    STAGE = 'SIGNED_CATALOGUE'
    require(dest == MERGE.PUBLISHED_B_MANIFEST,'candidate differs from fixed published B')
    published_b_entry()
    plan = {**readonly,'mode':'observe',
            'target':{'version':'test-'+b,'commit':b,'manifestSha256':dest},
            'sourceProof':source_proof(REF)}
    STAGE = 'SIGNED_BROWSER'
    report = run_browser(plan,'browser.cjs',pwd,120)
    STAGE = 'SIGNED_REPORT'
    require(report.get('result') == 'PUBLISHED_B_OBSERVED' and report.get('channel') == 'test'
            and report.get('mode') == 'observe' and report.get('baseline') == a and report.get('target') == b
            and report.get('manifestSha256') == dest and type(report.get('submissions')) is int
            and report['submissions'] == 0 and report.get('queueAcknowledged') is False,
            'historic A did not observe the reviewed B without a submission')
    STAGE = 'SIGNED_PROBE'
    after = proof()
    STAGE = 'SIGNED_RECEIPT'
    require(after['receipt'] is None and read_offer(after,ident,time.time(),a,b) == dest,
            'baseline or offer drifted after read-only UI')
    STAGE = 'SIGNED_CATALOGUE'
    published_b_entry()
    emit('HISTORICAL_B_OBSERVED',source=a,sourceId=ident,target=b,targetId=dest,submissions=0)


def create_install_permit(path, payload):
    fd = os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o444)
    with os.fdopen(fd,'w',encoding='ascii') as out:
        json.dump(payload,out)


def issue_historical_install_permit(p, boot_id):
    validate_plan(p)
    require(p['mode'] == MERGE.HISTORICAL_INSTALL_MODE and os.geteuid() == 0
            and type(boot_id) is str and str(uuid.UUID(boot_id)) == boot_id, 'wrong historical install fixture')
    payload = {'format':'homecloud-ci-historical-install-v1','fixtureId':p['id'],'bootId':boot_id,
               'source':MERGE.PUBLISHED_A,'sourceId':MERGE.PUBLISHED_A_MANIFEST,
               'target':MERGE.PUBLISHED_B,'targetId':MERGE.PUBLISHED_B_MANIFEST}
    create_install_permit(INSTALL_PERMIT,payload)


def issue_release_install_permit(p, boot_id):
    validate_plan(p)
    require(p['mode'] == MERGE.RELEASE_MODE and os.geteuid() == 0
            and type(boot_id) is str and str(uuid.UUID(boot_id)) == boot_id, 'wrong RELEASE install fixture')
    target = MERGE.approved_release_target()
    create_install_permit(RELEASE_PERMIT,
        {'format':'homecloud-ci-release-install-v1','fixtureId':p['id'],'bootId':boot_id,
         'source':MERGE.RELEASE_BASELINE_COMMIT,'sourceId':MERGE.RELEASE_BASELINE_MANIFEST,'target':target['commit'],
         'targetId':target['manifest'],'targetTag':target['tag']})


def check_terminal_receipt(proof, started, target, manifest, *, release_tag=None):
    require(proof.get('format') == 'homecloud-ui-update-proof-v1','untrusted independent terminal proof')
    installed_source(proof,manifest,target,release_tag=release_tag)
    receipt = proof['receipt']
    require(type(receipt) is dict and (receipt.get('format'),receipt.get('status'),receipt.get('phase'),receipt.get('manifestSha256')) ==
            ('homecloud-update-status-v1','INSTALLED','COMPLETE',manifest),'wrong historical terminal receipt')
    when = datetime.fromisoformat(receipt['updatedAt'])
    require(when.tzinfo is not None and started-1 <= when.timestamp() <= time.time()+5,'stale historical terminal receipt')


def install_published_b(p, readonly, ident, pwd, proof, boot_id):
    global STAGE
    validate_plan(p)
    a, b = p['source'], p['target']
    require(p['mode'] == MERGE.HISTORICAL_INSTALL_MODE and ident == MERGE.PUBLISHED_A_MANIFEST
            and readonly == {'origin':fixture_origin(p),'fixtureId':p['id'],'channel':'test',
                             'baseline':{'version':'test-'+a,'commit':a,'manifestSha256':ident}},
            'wrong fixed historical install source')
    dest = await_candidate(proof,ident,a,b,12*60)
    STAGE = 'SIGNED_CATALOGUE'
    require(dest == MERGE.PUBLISHED_B_MANIFEST,'candidate differs from fixed published B')
    published_b_entry()
    verify_published_b_bundle()
    STAGE = 'SIGNED_PROBE'
    before = proof()
    STAGE = 'SIGNED_RECEIPT'
    require(before.get('format') == 'homecloud-ui-update-proof-v1' and before['receipt'] is None
            and read_offer(before,ident,time.time(),a,b) == dest,
            'historical source, offer or idle queue changed before install')
    plan = {**readonly,'mode':'install','historicalInstall':True,'timeoutSeconds':900,
            'target':{'version':'test-'+b,'commit':b,'manifestSha256':dest},'sourceProof':source_proof(REF)}
    STAGE = 'HISTORICAL_INSTALL_GUARD'
    issue_historical_install_permit(p,boot_id)
    STAGE = 'SIGNED_BROWSER'
    started = time.time()
    report = run_browser(plan,'browser.cjs',pwd,1140)
    STAGE = 'SIGNED_REPORT'
    require(type(report) is dict and (report.get('result'),report.get('phase'),report.get('channel'),report.get('mode')) ==
            ('INSTALLED_UI','complete','test','install') and report.get('historicalInstall') is True
            and (report.get('baseline'),report.get('target'),report.get('manifestSha256')) == (a,b,dest)
            and type(report.get('submissions')) is int and report['submissions'] == 1
            and report.get('queueAcknowledged') is True and report.get('files') == FILE_CANARY_PASS,
            'historical browser installation or file continuity unproven')
    # Preserve the already-proven HTTP admission if an independent final read fails.
    kind = 'FINAL_SIGNED_PROBE'
    try:
        final = proof()
        kind = 'FINAL_SIGNED_RECEIPT'
        check_terminal_receipt(final,started,b,dest)
        kind = 'FINAL_SIGNED_CATALOGUE'
        published_b_entry()
    except Exception:
        raise ClosedUiFailure(('post_install_evidence',kind,1,True)) from None
    emit('HISTORICAL_UI_DONE',source=a,sourceId=ident,target=b,targetId=dest,submissions=1,
         queued=True,result='INSTALLED_UI',files=FILE_CANARY_PASS)


def next_test_entry():
    target = MERGE.verify_next_test_target(TOOL/'bootstrap.py')
    require(MERGE.test_tip(Path(REF)) == target['commit'], 'next signed TEST is not canonical')
    return target


def install_next_test_ui(p, readonly, ident, pwd, proof, boot_id):
    global STAGE
    validate_plan(p)
    target = MERGE.approved_next_test_target()
    a, b, manifest = MERGE.PUBLISHED_A, target['commit'], target['manifest']
    require(p['mode'] == MERGE.NEXT_TEST_MODE and ident == MERGE.PUBLISHED_A_MANIFEST
            and readonly == {'origin':fixture_origin(p),'fixtureId':p['id'],'channel':'test',
                             'baseline':{'version':'test-'+a,'commit':a,'manifestSha256':ident}},
            'wrong next TEST install source')
    offered = await_candidate(proof,ident,a,b,12*60)
    STAGE = 'SIGNED_CATALOGUE'
    require(offered == manifest and next_test_entry() == target, 'next signed TEST catalogue differs')
    STAGE = 'SIGNED_PROBE'
    before = proof()
    STAGE = 'SIGNED_RECEIPT'
    require(before.get('format') == 'homecloud-ui-update-proof-v1' and before['receipt'] is None
            and read_offer(before,ident,time.time(),a,b) == manifest,
            'next TEST source, offer or idle queue changed before install')
    plan = {**readonly,'mode':'install','nextTestFixture':True,'timeoutSeconds':900,
            'target':{'version':target['tag'],'commit':b,'manifestSha256':manifest},
            'sourceProof':{'format':'homecloud-ui-update-next-test-proof-v1','repository':REF,
                           'reviewedTargetCommit':b,'reviewedTargetTree':MERGE.NEXT_TEST_TREE}}
    STAGE = 'NEXT_TEST_INSTALL_GUARD'
    verify_release_loopback_bind(p)
    require(os.geteuid() == 0 and type(boot_id) is str and str(uuid.UUID(boot_id)) == boot_id,
            'next TEST permit requires the exact private guest boot')
    create_install_permit(NEXT_TEST_PERMIT,{'format':'homecloud-ci-next-test-install-v1',
        'fixtureId':p['id'],'bootId':boot_id,'source':a,'sourceId':ident,'target':b,'targetId':manifest})
    STAGE = 'SIGNED_BROWSER'
    started = time.time()
    report = run_browser(plan,'browser.cjs',pwd,1140)
    STAGE = 'SIGNED_REPORT'
    require(type(report) is dict and (report.get('result'),report.get('phase'),report.get('channel'),report.get('mode')) ==
            ('INSTALLED_UI','complete','test','install') and report.get('nextTestFixture') is True
            and (report.get('baseline'),report.get('target'),report.get('manifestSha256')) == (a,b,manifest)
            and type(report.get('submissions')) is int and report['submissions'] == 1
            and report.get('queueAcknowledged') is True and report.get('files') == FILE_CANARY_PASS,
            'next TEST browser installation or file continuity unproven')
    kind = 'FINAL_SIGNED_PROBE'
    try:
        final = proof()
        kind = 'FINAL_SIGNED_RECEIPT'
        check_terminal_receipt(final,started,b,manifest)
        kind = 'FINAL_LOOPBACK_BIND'
        verify_release_loopback_bind(p)
        kind = 'FINAL_SIGNED_CATALOGUE'
        require(next_test_entry() == target, 'next signed TEST target drifted')
    except Exception:
        raise ClosedUiFailure(('post_install_evidence',kind,1,True)) from None
    emit('NEXT_TEST_UI_DONE',source=a,sourceId=ident,target=b,targetId=manifest,
         submissions=1,queued=True,result='INSTALLED_UI',files=FILE_CANARY_PASS)


def verify_release_loopback_bind(p):
    validate_plan(p)
    require(p['mode'] in (MERGE.RELEASE_MODE,MERGE.NEXT_TEST_MODE) and os.geteuid() == 0,
            'not an explicitly bound signed UI fixture')
    ids = txt('/usr/bin/docker','ps','--quiet','--no-trunc',
              '--filter','label=com.docker.compose.project='+p['host'],
              '--filter','label=com.docker.compose.service=ingress',
              '--filter','label=com.docker.compose.oneoff=False',timeout=15)
    require(re.fullmatch(r'[a-f0-9]{64}',ids), 'unproven RELEASE ingress identity')
    raw = cmd('/usr/bin/docker','inspect','--type','container','--format',
              '{{json .NetworkSettings.Ports}}',ids,timeout=15)
    require(0 < len(raw) <= 4096, 'unproven RELEASE ingress bindings')
    actual = json.loads(raw,object_pairs_hook=MERGE.no_duplicates)
    expected = {'80/tcp':[{'HostIp':'127.0.0.1','HostPort':'8080'}],
                '443/tcp':[{'HostIp':'127.0.0.1','HostPort':str(FIXTURE_HTTPS_PORT)}]}
    require(type(actual) is dict and {k:v for k,v in actual.items() if v is not None} == expected,
            'RELEASE ingress not bound only to IPv4 loopback')


def install_release_ui(p, readonly, ident, pwd, proof, boot_id):
    global STAGE
    validate_plan(p)
    target = MERGE.approved_release_target()
    a, b, tag = MERGE.RELEASE_BASELINE_COMMIT, target['commit'], target['tag']
    start_tag = MERGE.RELEASE_BASELINE_TAG
    require(p['mode'] == MERGE.RELEASE_MODE and ident == MERGE.RELEASE_BASELINE_MANIFEST
            and readonly == {'origin':fixture_origin(p),'fixtureId':p['id'],'channel':'release',
                             'baseline':{'version':start_tag,'commit':a,'manifestSha256':ident}},
            'wrong fixed RELEASE install source')
    dest = await_candidate(proof,ident,a,b,12*60,source_tag=start_tag,target_tag=tag)
    STAGE = 'SIGNED_CATALOGUE'
    require(dest == target['manifest'] and MERGE.verify_official_release_target(TOOL/'bootstrap.py') == target,
            'worker offer differs from the signed official RELEASE target')
    STAGE = 'SIGNED_PROBE'
    before = proof()
    STAGE = 'SIGNED_RECEIPT'
    require(before.get('format') == 'homecloud-ui-update-proof-v1' and before['receipt'] is None
            and read_offer(before,ident,time.time(),a,b,source_tag=start_tag,target_tag=tag) == dest,
            'RELEASE baseline, offer or idle queue changed before install')
    plan = {**readonly,'mode':'install','releaseFixture':True,'timeoutSeconds':900,
            'target':{'version':tag,'commit':b,'manifestSha256':dest}}
    STAGE = 'RELEASE_INSTALL_GUARD'
    verify_release_loopback_bind(p)
    issue_release_install_permit(p,boot_id)
    STAGE = 'SIGNED_BROWSER'
    started = time.time()
    report = run_browser(plan,'browser.cjs',pwd,1140)
    STAGE = 'SIGNED_REPORT'
    require(type(report) is dict and (report.get('result'),report.get('phase'),report.get('channel'),report.get('mode')) ==
            ('INSTALLED_UI','complete','release','install') and report.get('releaseFixture') is True
            and (report.get('baseline'),report.get('target'),report.get('manifestSha256')) == (a,b,dest)
            and type(report.get('submissions')) is int and report['submissions'] == 1
            and report.get('queueAcknowledged') is True and report.get('files') == FILE_CANARY_PASS,
            'RELEASE browser installation or file continuity unproven')
    kind = 'FINAL_SIGNED_PROBE'
    try:
        final = proof()
        kind = 'FINAL_SIGNED_RECEIPT'
        check_terminal_receipt(final,started,b,dest,release_tag=tag)
        kind = 'FINAL_LOOPBACK_BIND'
        verify_release_loopback_bind(p)
        kind = 'FINAL_SIGNED_CATALOGUE'
        require(MERGE.verify_official_release_target(TOOL/'bootstrap.py') == target,'official RELEASE target drifted')
    except Exception:
        raise ClosedUiFailure(('post_install_evidence',kind,1,True)) from None
    emit('RELEASE_UI_DONE',source=a,sourceId=ident,target=b,targetId=dest,targetTag=tag,submissions=1,
         queued=True,result='INSTALLED_UI',files=FILE_CANARY_PASS)


def observe(p, ident, pwd):
    global STAGE
    a = p['source']
    root = Path('/opt')/p['host']
    db = '/home/'+USER+'/.pki/nssdb'
    cmd('install','-m','0644',str(root/'.runtime/tls/current/fullchain.pem'),str(BASE/'fixture.crt'))
    browser_cmd(['certutil','-A','-t','P,,','-n','HomeCloud fixture',
                 '-i',str(BASE/'fixture.crt'),'-d','sql:'+db])
    marker = Path('/run/homecloud-ui-update-acceptance.json')
    boot_id = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    is_release = p['mode'] == MERGE.RELEASE_MODE
    marker_format = 'homecloud-ci-release-disposable-v1' if is_release else 'homecloud-ui-update-disposable-v1'
    marker.write_text(json.dumps({'format':marker_format,'fixtureId':p['id'],
                      'bootId':boot_id,'origin':fixture_origin(p)}))
    marker.chmod(0o444)
    cmd('install','-D','-m','0755',str(TOOL/'host-probe.py'),PROBE)
    rule = Path('/etc/sudoers.d/hc-disposable-probe')
    rule.write_text(USER+' ALL=(root) NOPASSWD: '+PROBE+' ""\n')
    rule.chmod(0o440)
    cmd('visudo','-c','-f',str(rule))
    proof = lambda: json.loads(browser_cmd(['/usr/bin/sudo','-n',PROBE]))
    source = {'version':MERGE.RELEASE_BASELINE_TAG if is_release else 'test-'+a,'commit':a,'manifestSha256':ident}
    readonly = {'origin':fixture_origin(p),'fixtureId':p['id'],'channel':'release' if is_release else 'test','baseline':source}
    if is_release:
        install_release_ui(p,readonly,ident,pwd,proof,boot_id)
        return
    if p['mode'] == MERGE.NEXT_TEST_MODE:
        install_next_test_ui(p,readonly,ident,pwd,proof,boot_id)
        return
    if p['mode'] == MERGE.OBSERVE_MODE:
        observe_published_b(readonly,ident,pwd,proof)
        return
    if p['mode'] == MERGE.HISTORICAL_INSTALL_MODE:
        install_published_b(p,readonly,ident,pwd,proof,boot_id)
        return
    until = time.monotonic()+360
    ready = False
    while time.monotonic() < until and not ready:
        ready = read_current(proof(),ident,time.time(),a)
        if not ready:
            time.sleep(10)
    require(ready,'A discovery never became current')
    check = run_browser({**readonly,'sourceProof':source_proof(REF_A)},'observe-source.cjs',pwd,120)
    require(check == {'result':'SOURCE_UI_VERIFIED','source':a,'submissions':0}
            and read_current(proof(),ident,time.time(),a),'A source UI and host did not agree')
    require(MERGE.test_tip(Path(REF_A)) == a, 'canonical TEST moved before A_READY')
    if p['mode'] == 'signed-ui':
        require(MERGE.pull('B') is None, 'approved B merged before A_READY')
    if p['mode'] == 'install-a-only':
        emit('A_INSTALL_VERIFIED',source=a,sourceId=ident)
        return
    emit('A_READY',source=a,sourceId=ident)
    STAGE = 'WAIT_MERGED_B'
    b = prepare_target(a, ident, proof)
    emit('B_MERGED',source=a,target=b,sourceId=ident,tree=MERGE.B_TREE)
    dest = await_candidate(proof,ident,a,b,70*60)
    STAGE = 'SIGNED_CATALOGUE'
    built = official_entry()
    require(built['tag'] == 'test-'+b and built['manifestSha256'] == dest
            and MERGE.test_tip(Path(REF)) == b, 'B receipt and live signed catalogue disagree')
    plan = {**readonly,'mode':'install','timeoutSeconds':900,
            'target':{'version':'test-'+b,'commit':b,'manifestSha256':dest},
            'sourceProof':source_proof(REF)}
    STAGE = 'SIGNED_BROWSER'
    report = run_browser(plan,'browser.cjs',pwd,1140)
    STAGE = 'SIGNED_REPORT'
    require(report.get('result') == 'INSTALLED_UI' and report.get('submissions') == 1
            and report.get('baseline') == a and report.get('target') == b
            and report.get('manifestSha256') == dest and report.get('files') == FILE_CANARY_PASS,
            'UI or stock file continuity proof incomplete')
    emit('UI_DONE',source=a,target=b,sourceId=ident,targetId=dest,submissions=1,
         result='INSTALLED_UI',files=FILE_CANARY_PASS)


def source_proof(path):
    return {'format':'homecloud-ui-update-merge-proof-v1','repository':path,
            'reviewedTargetCommit':MERGE.REVIEW,'reviewedTargetTree':MERGE.B_TREE}


def freeze_reference(path, a):
    cmd('mount','--bind',path,path)
    cmd('mount','-o','remount,bind,ro,nodev,nosuid,noexec',path)
    require('ro' in txt('findmnt','-n','-o','OPTIONS','-M',path).split(','),'reference not readonly')
    require(browser_cmd(['git','-c','safe.directory='+path,'--git-dir='+path,
                         'rev-parse',a+'^{tree}']).decode().strip() == MERGE.A_TREE,
            'browser cannot verify source tree')


def fetch_reviewed_refs(repo):
    for rev,tree in {MERGE.PUBLIC:MERGE.A_TREE, MERGE.A_HEAD:MERGE.A_TREE,
                     MERGE.REVIEW:MERGE.B_TREE, MERGE.B_HEAD:MERGE.B_TREE}.items():
        MERGE.fetch_tree(repo,rev,tree)


def prepare_source(a, *, paired, historical=False):
    if historical:
        require(not paired and a == MERGE.PUBLISHED_A,'distinct historical source mode required')
        repo = Path(REF)
        MERGE.new_repo(repo)
        require(MERGE.admit_published_pair(repo) == (a,MERGE.PUBLISHED_B),'historic signed pair changed')
        fetch_reviewed_refs(repo)
        freeze_reference(REF,a)
        return
    repo = Path(REF_A)
    MERGE.new_repo(repo)
    MERGE.admit(repo,'A',exact=a)
    if paired:
        require(MERGE.pull('B') is None, 'B is not an open fixed PR')
        fetch_reviewed_refs(repo)
    else:
        MERGE.fetch_tree(repo,MERGE.PUBLIC,MERGE.A_TREE)
    freeze_reference(REF_A,a)


def prepare_target(a, ident, proof):
    repo = Path(REF)
    MERGE.new_repo(repo)
    deadline = time.monotonic()+25*60
    b = None
    while time.monotonic() < deadline:
        try:
            b = MERGE.admit(repo,'B',source=a)
            break
        except MERGE.Pending:
            # One request per 75 s stays under the unauthenticated GitHub budget for this window.
            time.sleep(75)
    require(b is not None, 'actual B merge unavailable')
    fetch_reviewed_refs(repo)
    MERGE.fetch_tree(repo,a,MERGE.A_TREE)
    MERGE.merge_parents(MERGE.git(repo,'cat-file','-p',a),
                        MERGE.A_TREE,(MERGE.PRE_TEST,MERGE.A_HEAD))
    freeze_reference(REF,a)
    current = official_entry()
    require(current['tag'] == 'test-'+a and current['manifestSha256'] == ident
            and read_current(proof(),ident,time.time(),a) and MERGE.test_tip(repo) == b,
            'B was published early or installed A/TEST changed')
    return b


def install_runtime(error, plan):
    if not INSTALL.needs_runtime(error) or plan.get('mode') not in ('install-a-only','signed-ui',*MERGE.HISTORICAL_MODES,MERGE.RELEASE_MODE,MERGE.NEXT_TEST_MODE):
        return None
    try:
        assert_vm(plan, txt('systemd-detect-virt','--vm'), socket.gethostname(),
                  Path('/sys/class/dmi/id/product_serial').read_text().strip())
        require(os.geteuid() == 0 and Path('/proc/1/comm').read_text().strip() == 'systemd',
                'not the disposable rootful guest')
        runtime = INSTALL.collect_runtime(plan['host'])
        if error.started_at is not None:
            try:
                error.startup = INSTALL.startup_observation(plan['host'], error.started_at, error.stock_exit)
            except Exception:
                pass
        return runtime
    except Exception:
        # A diagnostic failure may not obscure the original stock refusal.
        return None


def main():
    global STAGE
    p = json.loads(Path('/etc/hc-fixture.json').read_bytes())
    require(p['mode'] != REPLACEMENT_MODE, 'use only the dedicated signed replacement fixture')
    assert_vm(p,txt('systemd-detect-virt','--vm'),socket.gethostname(),
              Path('/sys/class/dmi/id/product_serial').read_text().strip())
    require(os.geteuid() == 0 and Path('/proc/1/comm').read_text().strip() == 'systemd','fresh rootful systemd required')
    require(not any(os.path.lexists(s) for s in ('/etc/homecloud','/opt/'+p['host'],'/var/lib/homecloud-update',
        REF_A,REF,PROBE,INSTALL_PERMIT,RELEASE_PERMIT,NEXT_TEST_PERMIT,'/run/homecloud-ui-update-acceptance.json','/etc/sudoers.d/hc-disposable-probe')),'nonempty guest')
    os.umask(0o022)
    BASE.mkdir(mode=0o755)
    STAGE = 'SYSTEMD_DOCKER'
    cmd('systemctl','start','docker')
    require(not txt('docker','--host','unix:///var/run/docker.sock','ps','-aq'),'existing containers')
    require('rootless' not in txt('docker','--host','unix:///var/run/docker.sock','info',
                                 '--format','{{json .SecurityOptions}}'),'rootless docker')
    if p['mode'] != 'host-only':
        STAGE = 'COMPOSE_PIN'
        select_install_compose(p)
        STAGE = 'SYSTEMD_DOCKER'
    cmd('docker','compose','version')
    for key in ('db','storage') + (('upload',) if p['ssd'] else ()):
        mount_private_disk(p,key)
    STAGE = 'BROWSER_SETUP'
    setup_browser()
    if p['mode'] != 'host-only':
        STAGE = 'FIXTURE_ORIGIN'
        configure_fixture_origin(p)
        STAGE = 'REFERENCE_CHECKOUT'
        verify_tools()
        if p['mode'] == MERGE.NEXT_TEST_MODE:
            repo = Path(REF)
            MERGE.new_repo(repo)
            require(MERGE.admit_next_test_pair(repo) == (p['source'],p['target']),
                    'wrong next TEST Git pair')
            freeze_reference(REF,p['source'])
        elif p['mode'] != MERGE.RELEASE_MODE:
            prepare_source(p['source'], paired=p['mode'] == 'signed-ui', historical=p['mode'] in MERGE.HISTORICAL_MODES)
    emit('HOST_READY')
    if p['mode'] != 'host-only':
        STAGE = 'SIGNED_CATALOGUE' if p['mode'] in (*MERGE.HISTORICAL_MODES,MERGE.RELEASE_MODE,MERGE.NEXT_TEST_MODE) else 'PUBLISHED_A'
        expected = already_published_source(p)
        STAGE = 'INSTALL_A'
        try:
            ident, pwd = install_source(p,expected)
        except INSTALL.InstallFailure as error:
            try:
                runtime = install_runtime(error, p)
                emit('STOP', **INSTALL.event(error, runtime, error.startup))
            finally:
                sys.exit(1)
        STAGE = 'SOURCE_UI'
        observe(p,ident,pwd)


if __name__ == '__main__':
    try:
        main()
    except FileCheckFailure as error:
        try:
            emit('STOP', stage='SIGNED_DISCOVERY_OR_UI', fileCheck=error.kind, submissions=error.submissions)
        finally:
            sys.exit(1)
    except ClosedUiFailure as error:
        try:
            phase,kind,count,ack,*worker = error.details
            emit('STOP',stage='SIGNED_BROWSER',updatePhase=phase,kind=kind,submissions=count,queued=ack,
                 **({'worker':worker[0]} if worker else {}))
        finally:
            sys.exit(1)
    except BrowserFailure as error:
        try:
            emit('STOP', **browser_event(error))
        finally:
            sys.exit(1)
    except Exception:
        # pexpect, subprocess and browser exceptions can contain credentials. Never print their buffers.
        try:
            emit('STOP',stage=STAGE)
        finally:
            sys.exit(1)
