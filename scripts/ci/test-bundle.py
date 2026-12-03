#!/usr/bin/env python3
"""Полный контракт TEST-поставки без production-квалификации."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import runpy
import subprocess
from types import SimpleNamespace

import release

ROOT = release.ROOT
PAIR = runpy.run_path(str(Path(__file__).with_name('test-channel.py')))

CATALOG = runpy.run_path(str(
    ROOT / 'deploy/user/release-catalog.py'
))

REQUIRED_SOURCE_PATHS = (
    set(release.SOURCE_PATHS)
    | set(PAIR['FILES'])
    | {
        'scripts/ci/test-bundle.py',
        '.github/workflows/ci-v2-fast.yml',
    }
)

FORMAT = 'homecloud-test-bundle-v1'
REPOSITORY = 'sv3t0v1k/homecloud'

DIGEST = re.compile(r'sha256:[a-f0-9]{64}')
REFERENCE = re.compile(
    r'ghcr[.]io/[a-z0-9/_-]+@sha256:[a-f0-9]{64}'
)

MANIFEST_TYPES = {
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
}

INDEX_TYPES = {
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
}

CONFIG_TYPES = {
    'application/vnd.oci.image.config.v1+json',
    'application/vnd.docker.container.image.v1+json',
}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(raw):
    return 'sha256:' + hashlib.sha256(raw).hexdigest()


def read_registry(reference):
    require(
        REFERENCE.fullmatch(reference),
        'Expected immutable GHCR reference',
    )

    raw = subprocess.check_output(
        [
            'docker', 'buildx', 'imagetools',
            'inspect', '--raw', reference,
        ],
        timeout=120,
    )

    require(
        0 < len(raw) <= 8 * 1024 * 1024,
        'Invalid registry manifest size',
    )

    return raw


def verified_manifest(reference, fetch):
    require(
        REFERENCE.fullmatch(reference),
        'Invalid immutable image reference',
    )

    expected = reference.rsplit('@', 1)[1]
    raw = fetch(reference)

    require(
        isinstance(raw, bytes)
        and 0 < len(raw) <= 8 * 1024 * 1024,
        'Invalid manifest response',
    )

    if digest(raw) != expected:
        # Some CLI versions append one newline.
        # Accept only bytes matching the original digest.
        require(
            raw.endswith(b'\n')
            and digest(raw[:-1]) == expected,
            'Registry manifest digest mismatch',
        )
        raw = raw[:-1]

    value = json.loads(raw)

    require(
        type(value) is dict
        and value.get('schemaVersion') == 2,
        'Invalid registry manifest',
    )

    return value


def runtime_artifact(reference, platform_digest, fetch=read_registry):
    require(
        DIGEST.fullmatch(platform_digest),
        'Invalid platform digest',
    )

    repository, pinned = reference.rsplit('@', 1)
    document = verified_manifest(reference, fetch)

    if pinned != platform_digest:
        require(
            document.get('mediaType') in INDEX_TYPES,
            'Expected an image index',
        )

        candidates = [
            entry for entry in document.get('manifests', [])
            if entry.get('platform', {}).get('os') == 'linux'
            and entry.get('platform', {}).get('architecture') == 'amd64'
        ]

        require(
            len(candidates) == 1
            and candidates[0].get('digest') == platform_digest,
            'Platform manifest differs from TEST evidence',
        )

        document = verified_manifest(
            repository + '@' + platform_digest, fetch,
        )

    require(
        document.get('mediaType') in MANIFEST_TYPES,
        'Expected exact platform manifest',
    )

    configuration = document.get('config', {})

    require(
        configuration.get('mediaType') in CONFIG_TYPES
        and DIGEST.fullmatch(configuration.get('digest', '')),
        'Invalid image configuration descriptor',
    )

    return {
        'reference': reference,
        'platform_digest': platform_digest,
        'config_digest': configuration['digest'],
    }


def source_contract(pair):
    paths = set(REQUIRED_SOURCE_PATHS)

    paths.update(
        'backend/src/migrations/' + item['file']
        for item in pair['schema_migrations']
    )

    result = {}

    for name in sorted(paths):
        path = ROOT / name

        require(
            path.is_file() and not path.is_symlink(),
            'Missing or unsafe source: ' + name,
        )

        actual = path.read_bytes()

        committed = subprocess.check_output(
            [
                'git', '--no-replace-objects',
                'show', pair['commit'] + ':' + name,
            ],
            cwd=ROOT,
        )

        require(
            actual == committed,
            'Source differs from published commit: ' + name,
        )

        result[name] = hashlib.sha256(actual).hexdigest()

    return result


def build(pair, fetch=read_registry):
    PAIR['source_check'](pair)

    require(
        pair['repository'] == REPOSITORY,
        'Unexpected TEST repository',
    )

    references = json.loads(
        (ROOT / 'scripts/ci/production-images.lock.json').read_text()
    )

    runtime = {}

    for role in ('backend', 'frontend'):
        image = pair['images'][role]

        runtime[role] = runtime_artifact(
            image['repository'] + '@' + image['digest'],
            image['platform_digest'],
            fetch,
        )

    for role in ('postgres', 'ingress'):
        reference = references[role]

        runtime[role] = runtime_artifact(
            reference,
            reference.rsplit('@', 1)[1],
            fetch,
        )

    sources = source_contract(pair)

    for migration in pair['schema_migrations']:
        name = 'backend/src/migrations/' + migration['file']

        require(
            sources[name] == migration['sha256'],
            'TEST migration source mismatch',
        )

    value = {
        'format': FORMAT,
        'channel': 'test',
        'tag': 'test-' + pair['commit'],
        'commit': pair['commit'],
        'repository': pair['repository'],
        'platform': 'linux/amd64',
        'images': pair['images'],
        'runtime': runtime,
        'source_files': sources,
        'schema_migrations': [
            item['name'] for item in pair['schema_migrations']
        ],
        'ci': pair['ci'],
        'test_manifest_sha256': pair['manifest_sha256'],
        'deployment_status': 'NOT_DEPLOYED',
    }

    value['manifest_sha256'] = release.identity(value)

    return CATALOG['validate_test_bundle'](
        value, required_sources=REQUIRED_SOURCE_PATHS,
    )


def sign_test_bundle(path, signature, public_key):
    value = json.loads(path.read_bytes())

    CATALOG['validate_test_bundle'](
        value, required_sources=REQUIRED_SOURCE_PATHS,
    )

    test_key = release.read_key_b64(
        public_key, 'публичный ключ TEST',
    )

    release_key = release.read_key_b64(
        ROOT / 'deploy/user/release-public.b64',
        'публичный ключ RELEASE',
    )

    require(
        test_key != release_key,
        'TEST must not use the RELEASE key',
    )

    require(
        not signature.exists() and not signature.is_symlink(),
        'Signature already exists',
    )

    release.sign_lock(
        SimpleNamespace(
            lock=path,
            signature=signature,
            public_key=public_key,
        ),
        private_env='TEST_SIGNING_PRIVATE_KEY_B64',
    )

    print('TEST_BUNDLE_SIGNATURE_PASS')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--signature', type=Path)
    parser.add_argument('--test-public-key', type=Path)
    args = parser.parse_args()

    require(
        bool(args.signature) == bool(args.test_public_key),
        'TEST signature requires an explicit TEST public key',
    )

    require(
        not args.output.exists() and not args.output.is_symlink(),
        'Output already exists',
    )

    pair = json.loads(args.manifest.read_bytes())
    value = build(pair)

    with args.output.open('x') as stream:
        json.dump(value, stream, indent=2)
        stream.write('\n')

    if args.signature:
        sign_test_bundle(
            args.output, args.signature, args.test_public_key,
        )
    else:
        print(
            'TEST_BUNDLE_UNSIGNED_PASS',
            value['manifest_sha256'],
        )


if __name__ == '__main__':
    main()
