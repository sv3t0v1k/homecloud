#!/usr/bin/env python3
"""Подписывает статический каталог для уже подписанных release-lock.json."""
import argparse
import base64
from contextlib import redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace

import release


USER_DEPLOY = release.ROOT / 'deploy' / 'user'
PUBLIC_KEY = USER_DEPLOY / 'release-public.b64'


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, USER_DEPLOY / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


bootstrap = load_module('homecloud_bootstrap', 'bootstrap.py')
catalog = load_module('homecloud_release_catalog', 'release-catalog.py')


def read_limited(path, limit):
    with path.open('rb') as handle:
        value = handle.read(limit + 1)
    release.require(0 < len(value) <= limit, 'недопустимый размер файла доказательства')
    return value


def candidate_entry(path, verify):
    payload = read_limited(path, bootstrap.MAX_LOCK_BYTES)
    signature = read_limited(path.with_name(path.name + '.sig'), 4096)
    verify(payload, signature.decode('ascii'))
    lock = json.loads(payload.decode('utf-8'), object_pairs_hook=catalog.json_object)
    release.require(type(lock) is dict and lock.get('repository') == bootstrap.REPOSITORY,
                    'неверный репозиторий подписанной поставки')
    if set(release.SOURCE_PATHS).issubset(lock['source_files']):
        release.shape(lock)
    else:
        release.historical_shape(lock, release.ROOT)
    return {'tag': lock['tag'], 'manifestSha256': lock['manifest_sha256']}


def current_epoch():
    return int(time.time())


def signed_envelope(body, public_key):
    payload = json.dumps(body, sort_keys=True, separators=(',', ':')).encode('ascii')
    with tempfile.TemporaryDirectory() as directory:
        lock_path = Path(directory) / 'catalog-payload.json'
        signature_path = lock_path.with_suffix('.sig')
        lock_path.write_bytes(payload)
        with redirect_stdout(io.StringIO()):
            release.sign_lock(SimpleNamespace(lock=lock_path, signature=signature_path,
                                               public_key=public_key))
        signature = signature_path.read_text(encoding='ascii').strip()
    envelope = {'payload': base64.b64encode(payload).decode('ascii'), 'signature': signature}
    return (json.dumps(envelope, separators=(',', ':')) + '\n').encode('ascii')


def sign(args):
    key = release.read_key_b64(args.public_key, 'публичный ключ релизов')
    if args.public_key == PUBLIC_KEY:
        release.require(key == bootstrap.trusted_public_key(),
                        'ключ каталога не совпадает с доверенным ключом установщика')

    def verify(raw, signature):
        bootstrap.verify_signature(raw, signature, key)

    locks = args.lock or []
    release.require(len(locks) <= catalog.MAX_ENTRIES, 'слишком много поставок в каталоге')
    body = {
        'format': catalog.CATALOG_FORMAT,
        'channel': args.channel,
        'sequence': args.sequence,
        'issuedAt': current_epoch() if args.issued_at is None else args.issued_at,
        'expiresAt': args.expires_at,
        'entries': [candidate_entry(path, verify) for path in locks],
    }
    with catalog.locked_cache(args.output) as directory:
        predecessor = catalog.read_cache(directory, args.output.name)
        prior = read_limited(args.previous, catalog.MAX_ENVELOPE_BYTES) if args.previous else None
        for evidence in (predecessor, prior):
            if evidence is not None:
                previous, _ = catalog.parse_catalog(evidence, verify, channel=args.channel,
                                                    require_fresh=False)
                release.require(args.sequence > previous['sequence'],
                                'номер каталога должен увеличиваться')

        envelope = signed_envelope(body, args.public_key)
        catalog.parse_catalog(envelope, verify, channel=args.channel, now=current_epoch)
        catalog.write_cache(directory, args.output.name, envelope)

    print(f'PASS: каталог {args.channel.upper()} подписан и проверен, номер {args.sequence}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--channel', choices=catalog.CHANNELS, required=True)
    parser.add_argument('--sequence', type=int, required=True)
    parser.add_argument('--issued-at', type=int, metavar='EPOCH')
    parser.add_argument('--expires-at', type=int, metavar='EPOCH', required=True)
    parser.add_argument('--previous', type=Path, help='предыдущий подписанный каталог этого канала')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--public-key', type=Path, default=PUBLIC_KEY)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument('--lock', type=Path, action='append', help='путь к lock с соседним файлом .sig')
    selection.add_argument('--revoke', action='store_true', help='подписать каталог без поставок')
    args = parser.parse_args()
    try:
        sign(args)
    except (catalog.CatalogInvalid, ValueError, bootstrap.Failure) as error:
        print(f'BLOCKED: {error}', file=sys.stderr)
        return 1
    except (KeyError, TypeError, OSError, subprocess.SubprocessError):
        print('BLOCKED: доказательства поставки или подпись недоступны', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
