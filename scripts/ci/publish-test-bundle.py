#!/usr/bin/env python3
"""Atomic publication of the signed TEST deployment bundle."""

import base64
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import time
from types import SimpleNamespace

import release

ROOT = release.ROOT
REPOSITORY = 'sv3t0v1k/homecloud'
BRANCH = 'homecloud-update-catalog'
REF = 'refs/heads/' + BRANCH

BUNDLE = runpy.run_path(str(
    Path(__file__).with_name('test-bundle.py')
))

CATALOG = BUNDLE['CATALOG']

BOOTSTRAP = runpy.run_path(str(
    ROOT / 'deploy/user/bootstrap.py'
))


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def api(path, method='GET', body=None):
    env = dict(os.environ)

    for name in (
        'TEST_SIGNING_PRIVATE_KEY_B64',
        'RELEASE_SIGNING_PRIVATE_KEY_B64',
    ):
        env.pop(name, None)

    args = [
        'gh', 'api', '--method', method,
        'repos/' + REPOSITORY + '/' + path,
    ]

    if body is not None:
        args += ['--input', '-']

    raw = subprocess.check_output(
        args,
        input=None if body is None else json.dumps(body).encode(),
        env=env,
        timeout=120,
    )

    return json.loads(raw)


def verify_source_authority(value):
    env = os.environ

    require(
        env.get('GITHUB_REPOSITORY') == REPOSITORY
        and env.get('GITHUB_REF') == 'refs/heads/test'
        and env.get('GITHUB_EVENT_NAME') == 'workflow_dispatch'
        and env.get('GITHUB_SHA') == value['commit']
        and env.get('GITHUB_RUN_ID') == value['ci']['run_id']
        and env.get('GITHUB_RUN_ATTEMPT') == value['ci']['attempt'],
        'Invalid TEST publication authority',
    )

    branch = api('branches/test')

    require(
        branch['protected'] is True
        and branch['commit']['sha'] == value['commit'],
        'TEST HEAD changed before publication',
    )


def sign_catalog(body, public_key):
    payload = json.dumps(
        body, sort_keys=True, separators=(',', ':')
    ).encode('ascii')

    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        message = root / 'catalog.json'
        signature = root / 'catalog.sig'

        message.write_bytes(payload)

        release.sign_lock(
            SimpleNamespace(
                lock=message,
                signature=signature,
                public_key=public_key,
            ),
            private_env='TEST_SIGNING_PRIVATE_KEY_B64',
        )

        return (
            json.dumps({
                'payload': base64.b64encode(payload).decode(),
                'signature': signature.read_text().strip(),
            }, separators=(',', ':')) + '\n'
        ).encode()


def catalog_body(previous, value, now):
    if previous:
        entries = previous['entries']

        if entries and entries[0]['tag'] == value['tag']:
            require(
                entries[0]['manifestSha256']
                == value['manifest_sha256'],
                'Previously published TEST identity changed',
            )

    return {
        'format': CATALOG['CATALOG_FORMAT'],
        'channel': 'test',
        'sequence': max(
            now,
            previous['sequence'] + 1 if previous else 1,
        ),
        'issuedAt': now,
        'expiresAt': now + 21 * 86400,
        'entries': [{
            'tag': value['tag'],
            'manifestSha256': value['manifest_sha256'],
        }],
    }


def branch_state():
    refs = api('git/matching-refs/heads/' + BRANCH)

    matches = [
        item for item in refs
        if item['ref'] == REF
    ]

    require(len(matches) <= 1, 'Ambiguous catalogue branch')

    if not matches:
        return None, None, {}

    head = matches[0]['object']['sha']
    commit = api('git/commits/' + head)
    tree = commit['tree']['sha']

    listing = api('git/trees/' + tree + '?recursive=1')

    require(
        listing.get('truncated') is False,
        'Incomplete catalogue inventory',
    )

    files = {
        item['path']: item
        for item in listing['tree']
        if item['type'] == 'blob'
    }

    return head, tree, files


def read_blob(entry):
    require(
        entry['mode'] == '100644',
        'Unsafe catalogue file mode',
    )

    result = api('git/blobs/' + entry['sha'])

    require(
        result['encoding'] == 'base64',
        'Unexpected blob encoding',
    )

    raw = base64.b64decode(result['content'])

    identity = hashlib.sha1(
        b'blob ' + str(len(raw)).encode() + b'\0' + raw
    ).hexdigest()

    require(
        identity == entry['sha'],
        'Catalogue blob identity mismatch',
    )

    return raw


def publish_files(head, tree, files):
    entries = []

    for name, raw in sorted(files.items()):
        blob = api('git/blobs', 'POST', {
            'content': base64.b64encode(raw).decode(),
            'encoding': 'base64',
        })

        entries.append({
            'path': name,
            'mode': '100644',
            'type': 'blob',
            'sha': blob['sha'],
        })

    body = {'tree': entries}

    if tree:
        body['base_tree'] = tree

    new_tree = api('git/trees', 'POST', body)

    commit = api('git/commits', 'POST', {
        'message': 'Опубликовать подписанную поставку TEST',
        'tree': new_tree['sha'],
        'parents': [head] if head else [],
    })

    if head:
        # Non-fast-forward update is refused by GitHub.
        result = api('git/refs/heads/' + BRANCH, 'PATCH', {
            'sha': commit['sha'],
            'force': False,
        })
    else:
        result = api('git/refs', 'POST', {
            'ref': REF,
            'sha': commit['sha'],
        })

    require(
        result['object']['sha'] == commit['sha'],
        'Catalogue reference was not updated',
    )


def publish(manifest, signature):
    value = json.loads(manifest.read_bytes())

    verify_source_authority(value)

    public_der = BOOTSTRAP['trusted_test_public_key']()

    def verify(raw, sig):
        BOOTSTRAP['verify_signature'](
            raw, sig, public_der,
        )

    BOOTSTRAP['verify_test_lock'](
        manifest.read_bytes(),
        signature.read_bytes(),
        public_der,
        value['tag'],
    )

    head, tree, files = branch_state()
    previous = None

    if 'test.json' in files:
        previous, _ = CATALOG['parse_catalog'](
            read_blob(files['test.json']),
            verify,
            channel='test',
            require_fresh=False,
        )

        if previous['entries']:
            old_entry = previous['entries'][0]
            old_commit = old_entry['tag'][5:]
            prefix = 'test/' + old_commit + '/'

            old_payload = read_blob(
                files[prefix + 'test-bundle.json']
            )
            old_signature = read_blob(
                files[prefix + 'test-bundle.json.sig']
            )

            old, _ = BOOTSTRAP['verify_test_lock'](
                old_payload,
                old_signature,
                public_der,
                old_entry['tag'],
            )

            require(
                old['manifest_sha256']
                == old_entry['manifestSha256'],
                'Previous TEST identity mismatch',
            )

            if old['commit'] != value['commit']:
                require(
                    int(value['ci']['run_id'])
                    > int(old['ci']['run_id']),
                    'TEST publication replay',
                )

    prefix = 'test/' + value['commit'] + '/'

    payloads = {
        prefix + 'test-bundle.json': manifest.read_bytes(),
        prefix + 'test-bundle.json.sig': signature.read_bytes(),
    }

    for name, raw in payloads.items():
        if name in files:
            require(
                read_blob(files[name]) == raw,
                'Immutable TEST evidence changed',
            )

    with tempfile.TemporaryDirectory() as directory:
        public = Path(directory) / 'test-public.b64'
        public.write_text(
            base64.b64encode(public_der).decode() + '\n'
        )

        now = int(time.time())

        body = catalog_body(previous, value, now)
        envelope = sign_catalog(body, public)

        CATALOG['parse_catalog'](
            envelope, verify, channel='test', now=now,
        )

    payloads['test.json'] = envelope

    verify_source_authority(value)
    publish_files(head, tree, payloads)

    print(
        'HOMECLOUD_SIGNED_TEST_PUBLISHED',
        value['manifest_sha256'],
    )


def renewed_catalog(previous, now):
    if previous is None:
        return None

    if previous['expiresAt'] > now + 7 * 86400:
        return None

    return {
        **previous,
        'sequence': max(now, previous['sequence'] + 1),
        'issuedAt': now,
        'expiresAt': now + 21 * 86400,
    }


def renew():
    env = os.environ

    authority = {
        'commit': env['GITHUB_SHA'],
        'ci': {
            'run_id': env['GITHUB_RUN_ID'],
            'attempt': env['GITHUB_RUN_ATTEMPT'],
        },
    }

    verify_source_authority(authority)

    public_der = BOOTSTRAP['trusted_test_public_key']()

    def verify(raw, sig):
        BOOTSTRAP['verify_signature'](
            raw, sig, public_der,
        )

    head, tree, files = branch_state()

    if 'test.json' not in files:
        print('TEST_CATALOG_NOT_INITIALIZED')
        return

    previous, _ = CATALOG['parse_catalog'](
        read_blob(files['test.json']),
        verify, channel='test',
        require_fresh=False,
    )

    now = int(time.time())
    body = renewed_catalog(previous, now)

    if body is None:
        print('TEST_CATALOG_STILL_FRESH')
        return

    for entry in previous['entries']:
        prefix = 'test/' + entry['tag'][5:] + '/'

        lock, _ = BOOTSTRAP['verify_test_lock'](
            read_blob(files[prefix + 'test-bundle.json']),
            read_blob(files[prefix + 'test-bundle.json.sig']),
            public_der,
            entry['tag'],
        )

        require(
            lock['manifest_sha256'] == entry['manifestSha256'],
            'TEST renewal identity mismatch',
        )

    with tempfile.TemporaryDirectory() as directory:
        public = Path(directory) / 'test-public.b64'
        public.write_text(
            base64.b64encode(public_der).decode() + '\n'
        )

        envelope = sign_catalog(body, public)

        CATALOG['parse_catalog'](
            envelope, verify, channel='test', now=now,
        )

    verify_source_authority(authority)

    publish_files(head, tree, {'test.json': envelope})

    print('HOMECLOUD_TEST_CATALOG_RENEWED', body['sequence'])


if __name__ == '__main__':
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--signature', type=Path)
    parser.add_argument('--renew', action='store_true')
    args = parser.parse_args()

    if args.renew:
        if args.manifest or args.signature:
            parser.error('--renew cannot publish a new bundle')
        renew()
    else:
        if not args.manifest or not args.signature:
            parser.error('manifest and signature are required')
        publish(args.manifest, args.signature)
