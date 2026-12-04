#!/usr/bin/env python3
"""Публикация подписанного каталога утверждённых RELEASE."""
import base64
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import time

import release

signer = runpy.run_path(str(
    Path(__file__).with_name('sign-update-catalog.py')
))
catalog = signer['catalog']
bootstrap = signer['bootstrap']

REPO = 'sv3t0v1k/homecloud'
BRANCH = 'homecloud-update-catalog'
PREFIX = 'repos/' + REPO + '/'
REF = 'refs/heads/' + BRANCH


def gh(*args, body=None):
    env = dict(os.environ)
    env.pop('RELEASE_SIGNING_PRIVATE_KEY_B64', None)
    return subprocess.check_output(
        ['gh', *args],
        input=None if body is None else json.dumps(body).encode(),
        env=env,
        stderr=subprocess.PIPE,
        timeout=120,
    )


def api(path, method='GET', body=None):
    args = ['api', '--method', method, PREFIX + path]
    if body is not None:
        args += ['--input', '-']
    return json.loads(gh(*args, body=body))


def git(*args):
    return subprocess.check_output(
        ['git', '--no-replace-objects', *args],
        cwd=release.ROOT,
    ).decode().strip()


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def version(tag):
    require(bool(bootstrap.TAG_RE.fullmatch(tag)), 'Некорректный тег')
    base, _, beta = tag.partition('-beta.')
    return tuple(map(int, base[1:].split('.'))) + (
        not beta, int(beta or 0)
    )


def select_entries(previous, incoming):
    if incoming is None:
        return None if previous is None else previous['entries']

    if previous and previous['entries']:
        current = max(
            previous['entries'], key=lambda x: version(x['tag'])
        )
        if version(incoming['tag']) < version(current['tag']):
            return None

        if incoming['tag'] == current['tag']:
            require(
                incoming == current,
                'Изменена идентичность опубликованного тега'
            )
            return None

    return [incoming]


def read_published_release(tag, verify):
    require(bool(release.TAG.fullmatch(tag)), 'Недопустимый RELEASE tag')

    remote = api('releases/tags/' + tag)
    require(
        remote['tag_name'] == tag
        and remote['draft'] is False
        and bool(remote['published_at']),
        'RELEASE ещё не опубликован'
    )

    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        gh(
            'release', 'download', tag,
            '--repo', REPO,
            '--pattern', 'release-lock.json',
            '--pattern', 'release-lock.json.sig',
            '--dir', str(root),
        )
        path = root / 'release-lock.json'
        entry = signer['candidate_entry'](path, verify)
        lock = json.loads(path.read_bytes())

        require(lock['tag'] == tag, 'RELEASE tag mismatch')
        release.historical_shape(lock, release.ROOT)

        remote_tag = api('git/ref/tags/' + tag)['object']
        require(
            remote_tag['type'] == 'tag'
            and remote_tag['sha'] == lock['tag_object'],
            'Аннотированный тег изменён'
        )
        require(
            all(name in lock['source_files']
                for name in bootstrap.UPGRADE_PATHS),
            'Поставка не поддерживает новый механизм обновлений'
        )
        return entry


def latest_published_release():
    releases = []
    page = 1

    while True:
        batch = api(
            'releases?per_page=100&page=' + str(page)
        )
        require(type(batch) is list, 'Invalid release inventory')

        releases.extend(
            item for item in batch
            if item.get('draft') is False
            and item.get('published_at')
            and release.TAG.fullmatch(item.get('tag_name', ''))
        )

        if len(batch) < 100:
            break

        page += 1

    return max(
        releases,
        key=lambda item: version(item['tag_name']),
        default=None,
    )


def scheduled_entries(previous, verify, now):
    # Explicitly revoked catalogues stay revoked.
    if previous is not None and not previous['entries']:
        return None

    latest = latest_published_release()

    current = max(
        previous['entries'] if previous else [],
        key=lambda item: version(item['tag']),
        default=None,
    )

    if latest is not None and (
        current is None
        or version(latest['tag_name']) > version(current['tag'])
    ):
        required = {
            'release-lock.json',
            'release-lock.json.sig',
            'upgrade-bootstrap.py',
            'upgrade-bootstrap.py.sig',
        }

        assets = {
            item['name'] for item in latest.get('assets', [])
        }

        if not required.issubset(assets):
            require(
                current is None,
                'New release lacks signed upgrade assets'
            )
            # Existing legacy releases predate this mechanism.
            return None

        incoming = read_published_release(
            latest['tag_name'], verify
        )

        return select_entries(previous, incoming)

    if previous is None:
        return None

    # Renew only when less than seven days remain.
    if previous['expiresAt'] - now > 7 * 86400:
        return None

    for entry in previous['entries']:
        require(
            read_published_release(entry['tag'], verify) == entry,
            'Published release identity changed'
        )

    return previous['entries']


def publish():
    require(os.environ.get('GITHUB_REPOSITORY') == REPO,
            'Неверный репозиторий публикации')

    main = api('branches/main')
    commit = git('rev-parse', 'HEAD')

    require(
        main['protected'] is True
        and main['commit']['sha'] == commit
        and git('rev-parse', 'refs/remotes/origin/main') == commit,
        'Публикация требует актуальную защищённую MAIN'
    )

    key = release.read_key_b64(
        signer['PUBLIC_KEY'], 'публичный ключ'
    )
    require(key == bootstrap.trusted_public_key(),
            'Несовпадение доверенного ключа')

    def verify(raw, signature):
        bootstrap.verify_signature(raw, signature, key)

    refs = api('git/matching-refs/heads/' + BRANCH)
    matching = [item for item in refs if item['ref'] == REF]
    require(len(matching) <= 1, 'Неоднозначная ветка каталога')

    previous = None
    old_sha = None

    if matching:
        branch_sha = matching[0]['object']['sha']
        files = api('contents?ref=' + branch_sha)

        if any(item['name'] == 'release.json' for item in files):
            old = api('contents/release.json?ref=' + branch_sha)
            require(old['type'] == 'file'
                    and old['encoding'] == 'base64',
                    'Некорректный предыдущий каталог')

            raw = base64.b64decode(old['content'])
            previous, _ = catalog.parse_catalog(
                raw, verify, channel='release',
                require_fresh=False,
            )
            old_sha = old['sha']

    tag = os.environ.get('PUBLISH_TAG', '').strip()

    now = int(time.time())

    if tag:
        if (
            os.environ.get('GITHUB_EVENT_NAME') == 'release'
            and not release.TAG.fullmatch(tag)
        ):
            print('CATALOG_UNRELATED_RELEASE')
            return

        entries = select_entries(
            previous,
            read_published_release(tag, verify),
        )
    else:
        entries = scheduled_entries(previous, verify, now)

    if entries is None:
        print('CATALOG_NO_CHANGE')
        return

    sequence = max(
        now, previous['sequence'] + 1 if previous else 1
    )
    body = {
        'format': catalog.CATALOG_FORMAT,
        'channel': 'release',
        'sequence': sequence,
        'issuedAt': now,
        'expiresAt': now + 21 * 86400,
        'entries': entries,
    }

    envelope = signer['signed_envelope'](
        body, signer['PUBLIC_KEY']
    )
    catalog.parse_catalog(
        envelope, verify, channel='release', now=now
    )

    if not matching:
        api('git/refs', method='POST', body={
            'ref': REF, 'sha': commit,
        })

    update = {
        'message': 'Актуализировать подписанный каталог RELEASE',
        'branch': BRANCH,
        'content': base64.b64encode(envelope).decode('ascii'),
    }

    if old_sha is not None:
        update['sha'] = old_sha

    result = api(
        'contents/release.json',
        method='PUT', body=update,
    )

    require(
        result['content']['path'] == 'release.json',
        'Каталог не опубликован'
    )

    print('HOMECLOUD_RELEASE_CATALOG_PUBLISHED', sequence)


if __name__ == '__main__':
    publish()
