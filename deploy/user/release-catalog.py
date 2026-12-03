"""Validate the signed channel catalogue and persist its replay watermark.

The caller supplies transport and the existing Ed25519 verifier. Only
CatalogUnavailable from the transport permits returning cached evidence.
Each channel has a separate cache path under a trusted local directory.
"""
import base64
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import stat


CATALOG_FORMAT = 'homecloud-update-catalog-v1'
MAX_ENVELOPE_BYTES = 64 * 1024
MAX_ENTRIES = 32
MAX_SAFE_INTEGER = 2**53 - 1
MAX_VALIDITY_SECONDS = 30 * 24 * 60 * 60
MAX_CLOCK_SKEW_SECONDS = 5 * 60
CHANNELS = ('release', 'test')
RELEASE_TAG = re.compile(r'v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-beta\.[1-9][0-9]*)?')
TEST_TAG = re.compile(r'test-[a-f0-9]{40}')
HASH = re.compile(r'[a-f0-9]{64}')


class CatalogInvalid(Exception):
    """The signed or locally persisted evidence cannot be trusted."""


class CatalogUnavailable(Exception):
    """No fresh catalogue is available because transport failed."""


def require(condition, reason):
    if not condition:
        raise CatalogInvalid(reason)


def json_object(pairs):
    result = dict(pairs)
    require(len(pairs) == len(result), 'catalogue has duplicate JSON keys')
    return result


def read_json(raw, keys):
    try:
        value = json.loads(raw.decode('utf-8'), object_pairs_hook=json_object)
    except (ValueError, RecursionError) as error:
        raise CatalogInvalid('catalogue JSON is invalid') from error
    require(type(value) is dict and value.keys() == set(keys),
            'catalogue JSON fields are invalid')
    return value


def decode_base64(value):
    require(type(value) is str, 'catalogue encoding is invalid')
    try:
        decoded = base64.b64decode(value, validate=True)
    except ValueError as error:
        raise CatalogInvalid('catalogue encoding is invalid') from error
    require(base64.b64encode(decoded).decode('ascii') == value,
            'catalogue encoding is invalid')
    return decoded


def fresh(catalog, now):
    now = now() if callable(now) else now
    require(type(now) is int and 0 < now <= MAX_SAFE_INTEGER,
            'catalogue clock is invalid')
    return (catalog['issuedAt'] <= now + MAX_CLOCK_SKEW_SECONDS
            and now < catalog['expiresAt'])


def parse_catalog(envelope_bytes, verify, *, channel, now=None, require_fresh=True):
    """Return the validated catalogue and its exact signed payload bytes."""
    require(channel in CHANNELS, 'catalogue channel is invalid')
    require(type(envelope_bytes) is bytes
            and 0 < len(envelope_bytes) <= MAX_ENVELOPE_BYTES,
            'catalogue size is invalid')
    envelope = read_json(envelope_bytes, ('payload', 'signature'))
    payload = decode_base64(envelope['payload'])
    signature = decode_base64(envelope['signature'])
    require(len(signature) == 64, 'catalogue signature has invalid length')
    try:
        verified = verify(payload, envelope['signature'])
    except Exception as error:
        raise CatalogInvalid('catalogue signature verification failed') from error
    require(verified is None or verified is True, 'catalogue signature verification failed')

    catalog = read_json(payload, (
        'format', 'channel', 'sequence', 'issuedAt', 'expiresAt', 'entries',
    ))
    require(catalog['format'] == CATALOG_FORMAT and catalog['channel'] == channel,
            'catalogue format or channel does not match')
    require(all(type(catalog[key]) is int and 0 < catalog[key] <= MAX_SAFE_INTEGER
                for key in ('sequence', 'issuedAt', 'expiresAt')),
            'catalogue sequence or timestamp is invalid')
    require(0 < catalog['expiresAt'] - catalog['issuedAt'] <= MAX_VALIDITY_SECONDS,
            'catalogue validity window is invalid')
    require(not require_fresh or fresh(catalog, now), 'catalogue is not fresh')

    entries = catalog['entries']
    require(type(entries) is list and len(entries) <= MAX_ENTRIES,
            'catalogue entries are invalid')
    tags = set()
    identities = set()
    for entry in entries:
        require(type(entry) is dict and entry.keys() == {'tag', 'manifestSha256'},
                'catalogue entry fields are invalid')
        tag, identity = entry['tag'], entry['manifestSha256']
        require(type(tag) is str and len(tag) <= 64
                and (RELEASE_TAG.fullmatch(tag) or (channel == 'test' and TEST_TAG.fullmatch(tag))),
                'catalogue entry tag is invalid')
        require(type(identity) is str and HASH.fullmatch(identity),
                'catalogue entry identity is invalid')
        require(tag not in tags and identity not in identities,
                'catalogue has duplicate entries')
        tags.add(tag)
        identities.add(identity)
    return catalog, payload


def private_file(descriptor):
    info = os.fstat(descriptor)
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
            and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600,
            'catalogue cache file metadata is unsafe')


@contextmanager
def locked_cache(path):
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        require(info.st_uid == os.geteuid() and not info.st_mode & 0o022,
                'catalogue cache directory metadata is unsafe')
        lock = os.open(path.name + '.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                       0o600, dir_fd=directory)
        try:
            private_file(lock)
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield directory
        finally:
            os.close(lock)
    finally:
        os.close(directory)


def read_cache(directory, name):
    try:
        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, 'rb') as handle:
        private_file(handle.fileno())
        return handle.read(MAX_ENVELOPE_BYTES + 1)


def write_cache(directory, name, envelope):
    temporary = '.catalogue-' + secrets.token_hex(16)
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o600, dir_fd=directory)
    try:
        with os.fdopen(descriptor, 'wb') as handle:
            os.fchmod(handle.fileno(), 0o600)
            handle.write(envelope)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def load_catalog(fetch, verify, cache_path, *, channel, now):
    """Fetch, verify and retain the high-water mark, including after expiry.

    A clock callback checks freshness after transport and signature validation.
    """
    path = Path(cache_path)
    try:
        with locked_cache(path) as directory:
            saved = read_cache(directory, path.name)
            cached, cached_payload = (None, None) if saved is None else parse_catalog(
                saved, verify, channel=channel, require_fresh=False,
            )
            try:
                envelope = fetch()
            except CatalogUnavailable:
                if cached is not None and fresh(cached, now):
                    return cached
                raise

            if cached is not None and type(envelope) is bytes and envelope == saved:
                require(fresh(cached, now), 'catalogue is not fresh')
                return cached
            catalog, payload = parse_catalog(envelope, verify, channel=channel, now=now)
            if cached is not None:
                require(catalog['sequence'] >= cached['sequence'],
                        'catalogue sequence is older than its watermark')
                if catalog['sequence'] == cached['sequence']:
                    require(payload == cached_payload, 'catalogue sequence was reused')
                    return catalog
            write_cache(directory, path.name, envelope)
            return catalog
    except OSError as error:
        raise CatalogInvalid('catalogue cache cannot be accessed safely') from error
