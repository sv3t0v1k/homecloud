#!/usr/bin/python3 -I
"""Read-only evidence for an independently provisioned disposable UI fixture."""

import datetime
import json
import os
from pathlib import Path
import re
import socket
import stat
import sys
from urllib.parse import urlsplit

BASE = Path('/var/lib/homecloud-update')
STATUS = BASE / 'status'
MARKER = Path('/run/homecloud-ui-update-acceptance.json')
CONFIG = Path('/etc/homecloud/update-worker.json')
GID = 65533
INSTALL_PERMIT = Path('/run/homecloud-ui-update-historical-install.json')
NEXT_TEST_PERMIT = Path('/run/homecloud-ui-update-next-test-install.json')
RELEASE_PERMIT = Path('/run/homecloud-ui-update-release-install.json')
WORKER_REASON_CODES = frozenset({
    'DISCOVERY_UNAVAILABLE', 'CATALOG_INVALID', 'CANDIDATE_CHANGED',
    'DEPLOYMENT_INTEGRITY', 'INCOMPATIBLE_DEPLOYMENT', 'INCOMPATIBLE_MIGRATIONS',
    'BACKUP_FAILED', 'HEALTH_CHECK_FAILED', 'RECOVERY_REQUIRED', 'UPDATE_FAILED',
    'INSUFFICIENT_DISK_SPACE', 'RESOURCE_CHECK_FAILED', 'RESOURCE_TIME_BUDGET_EXCEEDED',
    'SSD_UPLOADS_BUSY', 'SSD_DRAIN_UNAVAILABLE',
})


def require(ok):
    if not ok:
        raise ValueError('unsafe or incomplete fixture evidence')


def trusted_directory(path, gid, mode):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and info.st_gid == gid
            and stat.S_IMODE(info.st_mode) == mode and path.resolve(strict=True) == path)


def read_json(path, gid, mode, limit, *, optional=False, links=(1,)):
    try:
        opened = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if optional:
            return None
        raise
    with os.fdopen(opened, 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_gid == gid
                and stat.S_IMODE(info.st_mode) == mode and info.st_nlink in links
                and 0 < info.st_size <= limit)
        content = stream.read(limit + 1)
    require(len(content) == info.st_size)
    result = json.loads(content)
    require(type(result) is dict)
    return result


def check_fixture_endpoint(fixture_id, origin, config, *, release_fixture=False):
    require(type(fixture_id) is str and re.fullmatch(r'[a-f0-9]{12}',fixture_id) and type(origin) is str)
    parsed = urlsplit(origin)
    domain = f'hc-ui-update-{fixture_id}.example.test'
    channel = config.get('channel','release')
    port = parsed.port or 443
    # Stock rejects numeric origins; only explicitly marked fixtures may use
    # the exact guest-only DNS name for RELEASE, still on IPv4 loopback.
    require(not release_fixture or channel == 'release')
    named = channel == 'test' or release_fixture
    host = domain if named else '127.0.0.1'
    require(channel in ('test','release') and parsed.hostname == host
            and type(config.get('https_port')) is int and config['https_port'] == port
            and (parsed.port is None or 1 <= parsed.port <= 65535)
            and parsed.hostname == config.get('public_host')
            and origin == 'https://'+parsed.hostname+(f':{parsed.port}' if parsed.port else ''))
    if named:
        require(origin == f'https://{domain}:8443')
    if parsed.hostname == domain:
        rows = socket.getaddrinfo(domain,None,family=socket.AF_UNSPEC,type=socket.SOCK_STREAM)
        require(rows and all(row[0] == socket.AF_INET and row[4][0] == '127.0.0.1' for row in rows))


def project_fixture():
    marker = read_json(MARKER, 0, 0o444, 1024)
    fixture_id = marker.get('fixtureId')
    origin = marker.get('origin')
    release_fixture = marker.get('format') == 'homecloud-ci-release-disposable-v1'
    require(set(marker) == {'format', 'fixtureId', 'bootId', 'origin'}
            and (release_fixture or marker['format'] == 'homecloud-ui-update-disposable-v1')
            and type(fixture_id) is str and re.fullmatch(r'[a-f0-9]{12}', fixture_id)
            and socket.gethostname() == f'hc-ui-update-{fixture_id}'
            and marker['bootId'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip())
    config = read_json(CONFIG, 0, 0o600, 8192)
    require(config.get('format') == 'homecloud-user-update-worker-v1'
            and config.get('compose_project_dir') == f'/opt/hc-ui-update-{fixture_id}/repo')
    check_fixture_endpoint(fixture_id,origin,config,release_fixture=release_fixture)
    trusted_directory(BASE, 0, 0o750)
    trusted_directory(STATUS, GID, 0o750)
    return marker, config.get('channel','release')


def project(value, *names):
    return None if value is None else {name: value[name] for name in names if name in value}


def project_worker_receipt(receipt):
    proof = project(receipt,'format','status','phase','manifestSha256','updatedAt')
    if proof is not None and 'reasonCode' in receipt:
        reason = receipt['reasonCode']
        proof['reasonCode'] = reason if type(reason) is str and reason in WORKER_REASON_CODES else 'UNKNOWN'
    return proof


def archive_target(permit, marker, installed_id, *, channel='test', next_test=False):
    if permit is None:
        return None
    release = channel == 'release'
    require(not next_test or channel == 'test')
    fields = {'format','fixtureId','bootId','source','sourceId','target','targetId'}
    require(set(permit) == (fields|{'targetTag'} if release else fields)
            and permit['format'] == ('homecloud-ci-release-install-v1' if release else ('homecloud-ci-next-test-install-v1' if next_test else 'homecloud-ci-historical-install-v1'))
            and permit['fixtureId'] == marker['fixtureId'] and permit['bootId'] == marker['bootId']
            and all(type(permit[k]) is str and re.fullmatch(r'[a-f0-9]{40}',permit[k]) for k in ('source','target'))
            and all(type(permit[k]) is str and re.fullmatch(r'[a-f0-9]{64}',permit[k]) for k in ('sourceId','targetId'))
            and permit['source'] != permit['target'] and permit['sourceId'] != permit['targetId'])
    return permit['targetId'] if installed_id == permit['sourceId'] else None


def terminal_receipt(installed_id, target_id=None):
    current = read_json(STATUS / 'current.json', GID, 0o640, 4096, optional=True, links=(1, 2))
    if current is not None:
        return current
    if not isinstance(installed_id, str) or not re.fullmatch(r'[a-f0-9]{64}', installed_id):
        return None
    archive = STATUS / 'archive'
    if not os.path.lexists(archive):
        return None
    trusted_directory(archive, 0, 0o700)
    latest = None
    count = 0
    for path in archive.iterdir():
        count += 1
        require(count <= 1024)
        match = re.fullmatch(r'([a-f0-9]{64})-[a-f0-9]{16}\.json',path.name)
        if match is None or match[1] not in (installed_id,target_id):
            continue
        identity = match[1]
        receipt = read_json(path, GID, 0o640, 4096, links=(1, 2))
        require(receipt.get('manifestSha256') == identity and type(receipt.get('updatedAt')) is str)
        # A stock STOP for B can be archived while A stays installed. Only the
        # exact boot-bound target may supplement the installed manifest archive.
        bound_stop = identity != installed_id
        if bound_stop and (receipt.get('format'),receipt.get('status')) != ('homecloud-update-status-v1','STOP'):
            continue
        date = datetime.datetime.fromisoformat(receipt['updatedAt'])
        require(date.tzinfo is not None)
        rank = (bound_stop,date)
        if latest is None or latest[0] < rank:
            latest = rank, receipt
    return None if latest is None else latest[1]


def main():
    try:
        require(len(sys.argv) == 1 and os.geteuid() == 0 and sys.platform == 'linux')
        marker, channel = project_fixture()
        installed = read_json(STATUS / 'installed-lock.json', GID, 0o640, 8 * 1024 * 1024)
        installed_id = installed.get('manifest_sha256')
        next_test = os.path.lexists(NEXT_TEST_PERMIT)
        require(not next_test or (channel == 'test' and not os.path.lexists(INSTALL_PERMIT)
                                  and not os.path.lexists(RELEASE_PERMIT)))
        permit_path = NEXT_TEST_PERMIT if next_test else (RELEASE_PERMIT if channel == 'release' else INSTALL_PERMIT)
        target = archive_target(read_json(permit_path,0,0o444,1024,optional=True),marker,installed_id,
                                channel=channel,next_test=next_test)
        candidate = read_json(STATUS / 'release-candidate.json', GID, 0o640, 8192, optional=True)
        receipt = terminal_receipt(installed_id,target)
        if candidate is not None:
            available = candidate.get('available')
            require(available is None or type(available) is dict)
            candidate = project(candidate, 'format', 'channel', 'installedManifestSha256', 'expiresAt', 'status')
            candidate['available'] = project(available, 'version', 'gitSha', 'manifestSha256')
        print(json.dumps({
            'format': 'homecloud-ui-update-proof-v1',
            'installed': project(installed, 'format', 'repository', 'tag', 'commit', 'manifest_sha256', 'channel'),
            'candidate': candidate,
            'receipt': project_worker_receipt(receipt),
        }))
        return 0
    except (OSError, ValueError, TypeError, RecursionError):
        print('STOP: cannot prove disposable update fixture', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
