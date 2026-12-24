#!/usr/bin/env python3
"""Read closed TEST merge evidence and an exact pinned official RELEASE; no writes or tokens."""
import json
import re
import ssl
import subprocess
import time
from http.client import IncompleteRead
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, HTTPSHandler, ProxyHandler, Request, build_opener

REPO = 'sv3t0v1k/homecloud'
REMOTE = 'https://github.com/' + REPO + '.git'
API = 'https://api.github.com/repos/' + REPO + '/pulls/'
PUBLIC = '9f76b4b71fed2af1cb4ba562511b145e604424cf'
REVIEW = 'd77aa8a85aec3b4d6adebf69f42dbdb475776351'
PRE_TEST = 'b62f0832842c321249acf19d96471aee3cab6dbe'
A_HEAD = '4c82517d0e2e7cb566e57339d7ea39aaf82fe7f9'
PUBLISHED_A = 'f153b5680e8be2b7f2ac13a3df7ed41c16e21f48'
PUBLISHED_A_MANIFEST = '44aabd45654d76fa5ed127d0f62bd132a9890f2736866facf32165ed183b0ab1'
B_HEAD = 'b226b2a18114a90fccd3a205ff71ecdb68456f98'
A_TREE = 'ae8dd797f713ea592d581f9ff169583cb7c88bc9'
B_TREE = 'a98170e9c2c55a455d43001058239685effcd3f9'
PUBLISHED_B = '0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd'
PUBLISHED_B_MANIFEST = '103108204a660d3613dfbf5e7aa90501483fabab78aeec7613e6171335bd94ea'
RELEASE_INTENT = 'guest-release-ui'
RELEASE_MODE = 'release-ui'
RELEASE_BASELINE_TAG = 'v1.0.8'
RELEASE_BASELINE_COMMIT = '41281ad0b0289e4eaf5cfb5788381184cbbb402c'
RELEASE_BASELINE_MANIFEST = '4f50cc1d53d891418ad3698d1049d3c1c32800ee792a652d7de39c2b9b1a47ed'
# Review and pin the actual signed RELEASE draft. No input, env, ref or alias may fill this.
RELEASE_TARGET = {'tag': 'v1.0.9', 'commit': 'ebf092a8204597d5d6852b00a3f61d50294d0fdb', 'manifest': '3ac97225f8062be7a8b20d864013b23441620885601bb093590649476cda4a31', 'tag_object': '0e981dba62ffd23f34da052b9bc7cb1344e83986'}
NEXT_TEST_INTENT = 'guest-next-test-ui'
NEXT_TEST_MODE = 'next-test-ui'
PRIOR_NEXT_TEST_COMMIT = '5988e1caa64cd10fd3fab05d884608e07dfdfef1'
NEXT_TEST_COMMIT = 'f05424e927726cdde366f95d5255c167cfa7ddc3'
PRIOR_NEXT_TEST_TREE = '0841dd669ca4191ccd63995df31ca37cbf609ae1'
NEXT_TEST_TREE = 'da25e5ac5857c237ce3ebb358a52cf44889fbbb1'
PRIOR_NEXT_TEST_PR_HEAD = 'eda9b4b822b54509c859db916bfea8c564223891'
NEXT_TEST_PR_HEAD = '4e1278c796c05a4b1bae7c91ce8e738164da84b6'
# Fill only by a separately reviewed pin from the completed official signed TEST build.
PRIOR_NEXT_TEST_MANIFEST = 'a89b7086f85a47c7c172091950f6c0142069378ea0fe4c322e3389ed07c94115'
NEXT_TEST_MANIFEST = 'db7b39fc7b5ec927b6b3e1b96012d527d3b7a3925f262dbb585159b8e7396468'


def approved_next_test_target():
    manifest = NEXT_TEST_MANIFEST
    require(type(manifest) is str and re.fullmatch(r'[a-f0-9]{64}',manifest)
            and manifest not in ('0'*64,PUBLISHED_A_MANIFEST,PUBLISHED_B_MANIFEST,
                                 PRIOR_NEXT_TEST_MANIFEST,RELEASE_BASELINE_MANIFEST),
            'next signed TEST target manifest is not pinned')
    return {'tag':'test-'+NEXT_TEST_COMMIT,'commit':NEXT_TEST_COMMIT,'manifest':manifest}


def verify_next_test_target(bootstrap_path):
    target = approved_next_test_target()
    code = "import runpy,sys\n" + "\n".join((
        "m=runpy.run_path(sys.argv[1])",
        "tag,commit,manifest=sys.argv[2:]",
        "public=m['trusted_test_public_key']()",
        "entry=m['catalogue_entry'](channel='test',test_public_der=public)",
        "if (entry.get('tag'),entry.get('manifestSha256'))!=(tag,manifest): raise SystemExit(2)",
        "root=m['CATALOG_BASE']+'test/'+commit+'/'",
        "fetch=m['real_fetch']",
        "lock,_=m['verify_test_lock'](fetch(root+'test-bundle.json'),fetch(root+'test-bundle.json.sig'),public,tag)",
        "if (lock['commit'],lock['manifest_sha256'],lock['channel'])!=(commit,manifest,'test'): raise SystemExit(2)",
    ))
    subprocess.run(['/usr/bin/python3','-I','-B','-c',code,str(bootstrap_path),
                    *(target[key] for key in ('tag','commit','manifest'))],
                   env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent','LANG':'C'},
                   check=True,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=150)
    return target


def admit_next_test_pair(repo):
    target = approved_next_test_target()
    require(test_tip(repo) == target['commit'], 'next signed TEST target is not canonical')
    for commit, tree in ((PUBLIC,A_TREE),(PUBLISHED_A,A_TREE),(PUBLISHED_B,B_TREE),
                         (PRIOR_NEXT_TEST_COMMIT,PRIOR_NEXT_TEST_TREE),
                         (target['commit'],NEXT_TEST_TREE)):
        fetch_tree(repo,commit,tree)
    merge_parents(git(repo,'cat-file','-p',PUBLISHED_A),A_TREE,(PRE_TEST,A_HEAD))
    # Keep the full reviewed A → B → prior TEST → current TEST merge chain.
    merge_parents(git(repo,'cat-file','-p',PUBLISHED_B),B_TREE,(PUBLISHED_A,B_HEAD))
    merge_parents(git(repo,'cat-file','-p',PRIOR_NEXT_TEST_COMMIT),PRIOR_NEXT_TEST_TREE,
                  (PUBLISHED_B,PRIOR_NEXT_TEST_PR_HEAD))
    merge_parents(git(repo,'cat-file','-p',target['commit']),NEXT_TEST_TREE,
                  (PRIOR_NEXT_TEST_COMMIT,NEXT_TEST_PR_HEAD))
    require(test_tip(repo) == target['commit'], 'canonical TEST moved during next pair verification')
    return PUBLISHED_A,target['commit']

OBSERVE_INTENT = 'guest-observe-b'
OBSERVE_MODE = 'observe-published-b'
HISTORICAL_INSTALL_INTENT = 'guest-install-b'
HISTORICAL_INSTALL_MODE = 'install-published-b'
HISTORICAL_INTENTS = (OBSERVE_INTENT, HISTORICAL_INSTALL_INTENT)
HISTORICAL_MODES = (OBSERVE_MODE, HISTORICAL_INSTALL_MODE)
# Closed diagnostic wire values; raw child text is never evidence.
# Receipt vocabulary of the stock v1.0.6 worker. Unknown values never leave the guest.
WORKER_REASON_CODES = frozenset({
    'DISCOVERY_UNAVAILABLE', 'CATALOG_INVALID', 'CANDIDATE_CHANGED',
    'DEPLOYMENT_INTEGRITY', 'INCOMPATIBLE_DEPLOYMENT', 'INCOMPATIBLE_MIGRATIONS',
    'BACKUP_FAILED', 'HEALTH_CHECK_FAILED', 'RECOVERY_REQUIRED', 'UPDATE_FAILED',
    'INSUFFICIENT_DISK_SPACE', 'RESOURCE_CHECK_FAILED', 'RESOURCE_TIME_BUDGET_EXCEEDED',
    'SSD_UPLOADS_BUSY', 'SSD_DRAIN_UNAVAILABLE',
})
WORKER_TERMINAL_PHASES = {
    'STOP': ('PREPARATION','ROLLBACK','UNKNOWN'),
    'MANUAL_RECOVERY_REQUIRED': ('RECOVER','ROLLBACK','STALE_RUN','UNKNOWN'),
}


def worker_refusal(x):
    return (type(x) is dict and set(x) == {'status','phase','reasonCode'}
            and all(type(value) is str for value in x.values())
            and x['status'] in WORKER_TERMINAL_PHASES
            and x['phase'] in WORKER_TERMINAL_PHASES[x['status']]
            and x['reasonCode'] in WORKER_REASON_CODES|{'NONE','UNKNOWN'})


UPDATE_UI_PHASES = frozenset((
    'validate_plan', 'launch_browser', 'login', 'open_updates', 'source_verified',
    'observe_published_b', 'candidate_and_queue', 'file_canary_source', 'confirm_once',
    'await_host_terminal', 'fresh_browser_after_update', 'file_canary_target', 'complete', 'post_install_evidence',
))
POST_INSTALL_EVIDENCE_CODES = frozenset(('FINAL_SIGNED_PROBE','FINAL_SIGNED_RECEIPT','FINAL_SIGNED_CATALOGUE','FINAL_LOOPBACK_BIND'))
UPDATE_UI_CODES = frozenset((
    'INVALID_PLAN', 'INVALID_ORIGIN', 'INVALID_BASELINE', 'INVALID_TARGET',
    'INVALID_SOURCE_PROOF', 'SOURCE_PROOF_UNAVAILABLE', 'SOURCE_TREE_MISMATCH',
    'SOURCE_PARENTS_MISMATCH', 'UNSAFE_ORIGIN_ADDRESS', 'WRONG_SOURCE',
    'WRONG_ORIGIN', 'WRONG_CANDIDATE', 'WRONG_HOST_CANDIDATE',
    'WRONG_HOST_SOURCE', 'WRONG_HOST_TARGET', 'HOST_PROBE_UNAVAILABLE',
    'NO_VERIFIED_CANDIDATE', 'QUEUE_NOT_IDLE', 'JOB_UNAVAILABLE', 'HOST_REFUSED_UPDATE',
    'TERMINAL_NOT_PROVEN', 'REQUEST_NOT_QUEUED', 'UNEXPECTED_SUBMISSION',
    'UNEXPECTED_HTTP_STATUS', 'INVALID_API_RESPONSE', 'RUNNER_ERROR', 'OTHER',
    'NOT_HISTORICAL_INSTALL_FIXTURE', 'NOT_RELEASE_INSTALL_FIXTURE', 'NOT_NEXT_TEST_FIXTURE', 'FILE_CANARY_SOURCE_FAILED', 'FILE_CANARY_TARGET_FAILED',
    'LAST_WORKER_VALIDATION', 'LAST_WORKER_RUNNING',
)) | POST_INSTALL_EVIDENCE_CODES
PULLS = {
    'A': (175, 'work/ui-rehearsal-v1.0.6', A_HEAD),
    # Owner must pin a new, independently reviewed canonical PR on protected main.
    # Accept only the reviewed integrated TEST candidate and its exact merge.
    'B': (201, 'work/test-homecloud-next-integrated', B_HEAD),
}
SAFE_ENV = {'HOME': '/nonexistent', 'PATH': '/usr/bin:/bin', 'LANG': 'C',
            'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
            'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_TERMINAL_PROMPT': '0',
            'GIT_ALLOW_PROTOCOL': 'https'}


HTTP_RETRY = {403: 'HTTP_403', 429: 'HTTP_429', **dict.fromkeys((500, 502, 503, 504), 'HTTP_5XX')}
PULL_TIMEOUT = 15


class Pending(OSError):
    """Closed diagnostic only: transport or an approved PR still open."""

    def __init__(self, role, kind, retry_after=0):
        require(role in PULLS and kind in (*HTTP_RETRY.values(), 'TRANSPORT', 'STILL_OPEN'),
                'invalid pending PR evidence')
        super().__init__(f'PR_EVIDENCE {role} {kind}')
        self.kind, self.retry_after = kind, retry_after


def response_wait(headers):
    # For this endpoint GitHub supplies Retry-After seconds or a primary reset epoch.
    # Never emit header values or take another route to get around a wait.
    if headers is None:
        return 0

    def number(key):
        value = headers.get(key, '').strip()
        return int(value) if re.fullmatch(r'[0-9]{1,14}', value) else 0

    reset = number('X-RateLimit-Reset') if headers.get('X-RateLimit-Remaining') == '0' else 0
    return max(0, number('Retry-After'), reset - time.time())


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(value):
    return type(value) is str and re.fullmatch(r'[0-9a-f]{40}', value) is not None


def actual_sha(value):
    return sha(value) and value not in (PRE_TEST, PUBLIC, REVIEW, A_HEAD, B_HEAD, '0'*40)


def no_duplicates(pairs):
    x = {}
    for key, value in pairs:
        require(key not in x, 'duplicate GitHub evidence field')
        x[key] = value
    return x


def approved_release_target():
    target = RELEASE_TARGET
    require(type(target) is dict and set(target) == {'tag','commit','manifest','tag_object'},
            'signed RELEASE target is not pinned')
    tag = target['tag']
    version = re.fullmatch(r'v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})', tag) if type(tag) is str else None
    require(version is not None and tuple(map(int,version.groups())) > (1,0,8)
            and sha(target['commit']) and target['commit'] not in (PUBLIC,RELEASE_BASELINE_COMMIT,PUBLISHED_A,PUBLISHED_B,'0'*40)
            and sha(target['tag_object']) and target['tag_object'] not in (target['commit'],'0'*40)
            and type(target['manifest']) is str and re.fullmatch(r'[a-f0-9]{64}',target['manifest'])
            and target['manifest'] not in (RELEASE_BASELINE_MANIFEST,PUBLISHED_A_MANIFEST,PUBLISHED_B_MANIFEST,'0'*64),
            'invalid stable RELEASE target pins')
    return dict(target)


def verify_official_release_target(bootstrap_path):
    target = approved_release_target()
    code = "import runpy,sys\n" + "\n".join((
        "m=runpy.run_path(sys.argv[1])",
        "tag,commit,manifest,tag_object=sys.argv[2:]",
        "entry=m['catalogue_entry'](channel='release')",
        "if (entry.get('tag'),entry.get('manifestSha256'))!=(tag,manifest): raise SystemExit(2)",
        "root=m['RELEASES']+tag+'/'",
        "fetch=m['real_fetch']",
        "lock,_=m['verify_release_lock'](fetch(root+'release-lock.json'),fetch(root+'release-lock.json.sig'),tag)",
        "if (lock['commit'],lock['manifest_sha256'],lock['tag_object'])!=(commit,manifest,tag_object): raise SystemExit(2)",
    ))
    subprocess.run(['/usr/bin/python3','-I','-B','-c',code,str(bootstrap_path),
                    *(target[key] for key in ('tag','commit','manifest','tag_object'))],
                   env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent','LANG':'C'},
                   check=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                   stderr=subprocess.PIPE,timeout=150)
    return target


def approved_pull(role):
    require(role in PULLS, 'unknown rehearsal role')
    number, branch, head = PULLS[role]
    if role == 'B':
        require(type(number) is int and number > 181, 'integrated B GitHub PR not pinned')
    return number, branch, head


def parse_pull(role, x):
    """Return no SHA for unmerged PRs, even if GitHub exposes a synthetic merge SHA."""
    number, branch, head = approved_pull(role)
    require(isinstance(x, dict), 'invalid PR response')
    base, h = x.get('base'), x.get('head')
    require(isinstance(base, dict) and isinstance(h, dict), 'invalid GitHub PR branch evidence')
    for record in (base, h):
        repo = record.get('repo')
        require(isinstance(repo, dict) and repo.get('full_name') == REPO,
                'wrong GitHub PR repository')
    require(type(x.get('number')) is int and x['number'] == number and base.get('ref') == 'test'
            and h.get('ref') == branch and h.get('sha') == head
            and type(x.get('merged')) is bool, 'wrong fixed PR, branch or approved head')
    if x.get('state') == 'open' and x['merged'] is False:
        require(x.get('merged_at') is None, 'inconsistent GitHub PR state')
        return None
    require(x.get('state') == 'closed' and x['merged'] is True and x.get('draft') is False
            and type(x.get('merged_at')) is str
            and re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z', x['merged_at'])
            and actual_sha(x.get('merge_commit_sha')), 'not an actual approved merged PR')
    return x['merge_commit_sha']


def pull(role):
    url = API + str(approved_pull(role)[0])
    request = Request(url, headers={'Accept': 'application/vnd.github+json',
                                   'X-GitHub-Api-Version': '2022-11-28',
                                   'User-Agent': 'HomeCloud-disposable-TEST-rehearsal',
                                   'Cache-Control': 'no-cache'})
    opener = build_opener(ProxyHandler({}), HTTPSHandler(context=ssl.create_default_context()), NoRedirect())
    try:
        with opener.open(request, timeout=PULL_TIMEOUT) as result:
            require(result.geturl() == url and result.status == 200 and
                    result.headers.get_content_type() == 'application/json', 'noncanonical GitHub PR response')
            raw = result.read(256 * 1024 + 1)
    except HTTPError as error:
        try:
            if error.code in HTTP_RETRY:
                raise Pending(role, HTTP_RETRY[error.code], response_wait(error.headers)) from None
            raise ValueError('canonical GitHub PR evidence refused') from None
        finally:
            error.close()
    except (TimeoutError, ConnectionError, IncompleteRead, URLError, ssl.SSLCertVerificationError) as error:
        if isinstance(getattr(error, 'reason', error), ssl.SSLCertVerificationError):
            raise ValueError('GitHub PR peer verification refused') from None
        raise Pending(role, 'TRANSPORT') from None
    require(len(raw) <= 256 * 1024, 'oversize GitHub PR evidence')
    return parse_pull(role, json.loads(raw, object_pairs_hook=no_duplicates))


def require_merged(role, actual):
    if actual is None:
        raise Pending(role, 'STILL_OPEN')
    return actual


def pull_before_guest(role, *, merged):
    # Only the fixed public PR GET is retried, within a fraction of HOST_READY.
    # Git object and protected TEST evidence below always run independently.
    deadline = time.monotonic() + 300
    for attempt, delay in enumerate((5, 15, 45, None), 1):
        try:
            actual = pull(role)
            return require_merged(role, actual) if merged else actual
        except Pending as error:
            reason = f'{error}; attempts {attempt}'
            if delay is None:
                raise ValueError(reason) from None
            if error.kind in ('HTTP_403', 'HTTP_429'):
                delay = max(delay, 60 * 2**(attempt-1))
            delay = max(delay, error.retry_after)
            if time.monotonic() + delay + PULL_TIMEOUT > deadline:
                raise ValueError(reason + '; retry budget') from None
            time.sleep(delay)
            if time.monotonic() + PULL_TIMEOUT > deadline:
                raise ValueError(reason + '; retry budget') from None


def git(repo, *args, timeout=60):
    return subprocess.run(['git', '--git-dir=' + str(repo), '-c', 'http.sslVerify=true',
                           '-c', 'http.followRedirects=false', *args], env=SAFE_ENV, check=True,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=timeout).stdout


def new_repo(repo):
    repo.mkdir(mode=0o755)
    git(repo, 'init', '--bare', '-q')


def fetch_tree(repo, rev, expected):
    require(sha(rev) and sha(expected), 'invalid fixed Git object identity')
    git(repo, 'fetch', '-q', '--no-tags', '--depth=1', REMOTE, rev, timeout=180)
    require(git(repo, 'cat-file', '-t', rev).strip() == b'commit'
            and git(repo, 'rev-parse', '--verify', rev + '^{tree}').strip() == expected.encode(),
            'entire Git tree does not match the reviewed tree')


def test_tip(repo):
    out = git(repo, 'ls-remote', '--exit-code', REMOTE, 'refs/heads/test', timeout=30)
    pattern = rb'([0-9a-f]{40})\trefs/heads/test\n'
    match = re.fullmatch(pattern, out)
    require(match is not None, 'canonical GitHub TEST ref unavailable')
    return match.group(1).decode('ascii')


def merge_parents(raw, tree, parents):
    """Read object headers rather than rev-list, which hides shallow parents."""
    require(len(raw) <= 64 * 1024 and b'\n\n' in raw and sha(tree)
            and all(sha(p) for p in parents), 'invalid merge commit headers')
    headers = raw.split(b'\n\n', 1)[0].splitlines()
    require(headers and headers[0] == b'tree ' + tree.encode('ascii') and
            [s[7:] for s in headers if s.startswith(b'parent ')] ==
            [p.encode('ascii') for p in parents], 'merge parent order or entire tree differs')


def verify_current(repo, role, actual, source=None):
    approved_head, tree, first = (A_HEAD, A_TREE, PRE_TEST) if role == 'A' else (B_HEAD, B_TREE, source)
    require(role in PULLS and actual_sha(actual) and sha(first) and actual != first,
            'invalid actual merge identity')
    if role == 'B':
        require(actual_sha(source), 'B requires admitted actual A')
    require(test_tip(repo) == actual, 'actual merge is not the current canonical TEST tip')
    fetch_tree(repo, actual, tree)
    merge_parents(git(repo, 'cat-file', '-p', actual), tree, (first, approved_head))
    require(test_tip(repo) == actual, 'canonical TEST moved during merge verification')
    return actual


def admit(repo, role, source=None, exact=None, *, prelaunch=False):
    actual = pull_before_guest(role, merged=True) if prelaunch else require_merged(role, pull(role))
    require(exact is None or actual == exact, 'canonical PR merge does not match the observed evidence')
    return verify_current(repo, role, actual, source)


def admit_published_pair(repo, *, prelaunch=False):
    """For observation only: authenticate historic A without making it current."""
    actual = pull_before_guest('A', merged=True) if prelaunch else require_merged('A', pull('A'))
    require(actual == PUBLISHED_A, 'historic A merge differs from the fixed source')
    fetch_tree(repo, actual, A_TREE)
    merge_parents(git(repo, 'cat-file', '-p', actual), A_TREE, (PRE_TEST, A_HEAD))
    return actual, admit(repo, 'B', source=actual, exact=PUBLISHED_B, prelaunch=prelaunch)
