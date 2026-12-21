#!/usr/bin/env python3
"""Read only the exact same-run gh artifact and verify it before installing."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
from typing import NamedTuple
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
import zipfile


REPOSITORY = 'sv3t0v1k/homecloud'
REPOSITORY_ID = 1361208027
LIMIT = 64 * 1024**2


class Context(NamedTuple):
    artifact_id: int
    archive_sha256: str
    binary_sha256: str
    run_id: int
    attempt: int
    commit: str


def validate_artifact(metadata, ctx):
    origin = metadata.get('workflow_run') or {}
    size = metadata.get('size_in_bytes')
    if (metadata.get('id') != ctx.artifact_id
            or metadata.get('name') != f'release-draft-gh-{ctx.attempt}'
            or metadata.get('expired') is not False
            or metadata.get('digest') != f'sha256:{ctx.archive_sha256}'
            or type(size) is not int or not 0 < size <= LIMIT
            or origin.get('id') != ctx.run_id
            or origin.get('head_sha') != ctx.commit
            or origin.get('head_branch') != 'main'
            or origin.get('repository_id') != REPOSITORY_ID
            or origin.get('head_repository_id') != REPOSITORY_ID):
        raise ValueError('Qualified gh artifact provenance mismatch')
    return size


def verify_gh_zip(raw, ctx):
    if len(raw) > LIMIT or hashlib.sha256(raw).hexdigest() != ctx.archive_sha256:
        raise ValueError('Archive digest mismatch for qualified gh')
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        files = archive.infolist()
        if len(files) != 1 or files[0].filename != 'gh':
            raise ValueError('Unexpected qualified gh archive path')
        member = files[0]
        if (stat.S_IFMT(member.external_attr >> 16) not in (0, stat.S_IFREG)
                or member.flag_bits & 1 or not 0 < member.file_size <= LIMIT):
            raise ValueError('Invalid qualified gh archive member')
        binary = archive.read(member)
    if hashlib.sha256(binary).hexdigest() != ctx.binary_sha256:
        raise ValueError('Binary digest mismatch for qualified gh')
    return binary


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def read_artifact(ctx, token):
    # Keep the bearer token scoped to api.github.com. The presigned URL and
    # credentials never appear in output or error messages.
    client = build_opener(NoRedirect())
    headers = {'Authorization': f'Bearer {token}',
               'Accept': 'application/vnd.github+json',
               'X-GitHub-Api-Version': '2022-11-28'}
    url = f'https://api.github.com/repos/{REPOSITORY}/actions/artifacts/{ctx.artifact_id}'
    try:
        with client.open(Request(url, headers=headers), timeout=30) as reply:
            size = validate_artifact(json.loads(reply.read(64 * 1024)), ctx)
        try:
            with client.open(Request(url + '/zip', headers=headers), timeout=30):
                raise ValueError('Qualified gh archive redirect missing')
        except HTTPError as e:
            if e.code != 302:
                raise
            with e:
                location = e.headers.get('Location', '')
        u = urlsplit(location)
        if (u.scheme != 'https' or u.username or u.password or u.port is not None
                or not (u.hostname or '').endswith((
                    '.blob.core.windows.net', '.githubusercontent.com'))):
            raise ValueError('Untrusted qualified gh archive destination')
        with client.open(Request(location), timeout=90) as reply:
            raw = reply.read(size + 1)
    except (HTTPError, URLError, TimeoutError, OSError):
        raise ValueError('Cannot read qualified gh artifact') from None
    if len(raw) != size:
        raise ValueError('Qualified gh archive size mismatch')
    return verify_gh_zip(raw, ctx)


def main():
    e = os.environ
    def exact(name, pattern):
        value = e[name]
        if not re.fullmatch(pattern, value):
            raise ValueError('Invalid qualified gh binding: ' + name)
        return value

    if (e.get('GITHUB_ACTIONS') != 'true'
            or e.get('RUNNER_ENVIRONMENT') != 'github-hosted'
            or e.get('GITHUB_REPOSITORY') != REPOSITORY
            or e.get('GITHUB_REPOSITORY_ID') != str(REPOSITORY_ID)
            or e.get('GITHUB_EVENT_NAME') != 'workflow_dispatch'
            or e.get('GITHUB_REF') != 'refs/heads/main'
            or e.get('GITHUB_REF_PROTECTED') != 'true'):
        raise ValueError('Qualified gh must be restored by protected MAIN')
    ctx = Context(
        int(exact('QUALIFIED_GH_ID', r'[1-9][0-9]*')),
        exact('QUALIFIED_GH_DIGEST', r'(?:sha256:)?[0-9a-f]{64}').removeprefix('sha256:'),
        exact('QUALIFIED_GH_SHA256', r'[0-9a-f]{64}'),
        int(exact('GITHUB_RUN_ID', r'[1-9][0-9]*')),
        int(exact('GITHUB_RUN_ATTEMPT', r'[1-9][0-9]*')),
        exact('GITHUB_SHA', r'[0-9a-f]{40}'),
    )
    if ctx.commit != e.get('COMMIT'):
        raise ValueError('Qualified gh source commit mismatch')
    binary = read_artifact(ctx, e['GH_TOKEN'])
    root = Path(e['RUNNER_TEMP']).resolve(strict=True)
    directory = root / 'qualified-release-gh'
    directory.mkdir(mode=0o700)
    bin_dir = directory / 'bin'
    bin_dir.mkdir(mode=0o700)
    with (bin_dir / 'gh').open('xb') as f:
        f.write(binary)
        os.fchmod(f.fileno(), 0o500)
    print('QUALIFIED_DRAFT_GH_PASS')


if __name__ == '__main__':
    main()
