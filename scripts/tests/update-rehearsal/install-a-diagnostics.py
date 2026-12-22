#!/usr/bin/env python3
"""Closed diagnostics for signed disposable A installation. Never relay child output."""
from contextlib import contextmanager
from calendar import timegm
import datetime
import os
import re
import selectors
import subprocess
import time

STAGES = frozenset({
    'GUEST_MEMORY', 'FETCH', 'VERIFY_LOCAL', 'SIGNATURE_LOCK', 'ANSWERS', 'PTY_START',
    'PROMPT_EMAIL', 'PROMPT_NAME', 'PROMPT_PASSWORD', 'PROMPT_REPEAT', 'INSTALLER_EXIT',
    'WORKER_PATH', 'WORKER_ARCHIVE_TIMER',
})
_TERMINAL = frozenset({'PTY_START', 'PROMPT_EMAIL', 'PROMPT_NAME', 'PROMPT_PASSWORD',
                       'PROMPT_REPEAT', 'INSTALLER_EXIT'})
_WORKER = frozenset({'WORKER_PATH', 'WORKER_ARCHIVE_TIMER'})
_BOOTSTRAP = frozenset({'FETCH', 'VERIFY_LOCAL'})
_GENERIC = frozenset({'TIMEOUT', 'COMMAND_FAILED', 'MISSING_FILE', 'PERMISSION_DENIED',
                      'IO_ERROR', 'REFUSED', 'ASSERTION_FAILED', 'UNEXPECTED'})

# Exact, complete lines (apart from the normal newline and optional PTY CR).
# Order is the preference when the stock installer reports a secondary failure.
_TERMINAL_LINES = (
    ('STOP: Требуются установленная RAM 8 GiB и >=2 GiB доступно перед стартом', 'PREFLIGHT_MEMORY'),
    ('STOP: Нужен local native rootful Linux Docker без userns remap', 'PREFLIGHT_DOCKER'),
    ('STOP: Нужен диск с ROTA=0', 'PREFLIGHT_UPLOAD_MEDIA'),
    ('STOP: Недостаточно места/нет capacity budget', 'PREFLIGHT_DISK_SPACE'),
    ('STOP: Serial physical disk не совпадает', 'PREFLIGHT_DISK_IDENTITY'),
    ('STOP: UUID диска не совпадает', 'PREFLIGHT_DISK_IDENTITY'),
    ('STOP install: для создания первого администратора нужен интерактивный терминал', 'INSTALLER_TTY'),
    ('STOP: BOOTSTRAP_TTY_REQUIRED', 'INSTALLER_TTY'),
    ('STOP: BOOTSTRAP_SCHEMA_NOT_READY', 'INSTALLER_DB_SCHEMA'),
    ('STOP: BOOTSTRAP_DATABASE_NOT_CONFIGURED', 'INSTALLER_DB_SCHEMA'),
    ('STOP install: probe не пройден', 'INSTALLER_PROBE'),
    ('STOP install: нужен работающий Docker с плагином compose', 'INSTALLER_DOCKER'),
    ('STOP install: неверный канал в answers', 'INSTALLER_ANSWERS'),
    ('STOP install: --channel противоречит update_channel в answers', 'INSTALLER_ANSWERS'),
    ('STOP install: генерация отклонена', 'INSTALLER_GENERATE'),
    ('STOP install: не удалось скачать образы', 'INSTALLER_IMAGE_PULL'),
    ('STOP install: preflight отказал', 'INSTALLER_PREFLIGHT'),
    ('STOP install: подготовка backend отклонена', 'INSTALLER_BACKEND_UP'),
    ('STOP install: не удалось остановить backend', 'INSTALLER_BACKEND_STOP'),
    ('STOP install: создание первого администратора отклонено', 'INSTALLER_OWNER'),
    ('STOP install: не удалось подтвердить первого администратора', 'INSTALLER_OWNER'),
    ('STOP install: привязка владельца обновлений отклонена', 'INSTALLER_OWNER_BINDING'),
    ('STOP install: запуск отклонён', 'INSTALLER_START'),
)
_WORKER_LINES = (
    ('    предупреждение: bootstrap не выполнен — сервер работает, но', 'WORKER_BOOTSTRAP'),
    ('    предупреждение: systemd-юниты не включены — сервер работает, но', 'SYSTEMD_ENABLE'),
)
_BOOTSTRAP_LINES = (
    ('bootstrap: STOP: подписанный каталог недоступен или не прошёл проверку', 'BOOTSTRAP_CATALOGUE_REFUSED'),
    ('bootstrap: STOP: TEST: каталог и манифест различаются', 'BOOTSTRAP_MANIFEST_MISMATCH'),
    ('bootstrap: STOP: TEST: неполный механизм обновления', 'BOOTSTRAP_BUNDLE_INCOMPLETE'),
    ('bootstrap: STOP: TEST: локальное доказательство изменилось', 'BOOTSTRAP_LOCAL_EVIDENCE_CHANGED'),
    ('bootstrap: STOP: локальное доказательство RELEASE изменилось', 'BOOTSTRAP_LOCAL_EVIDENCE_CHANGED'),
    ('bootstrap: STOP: подпись release-lock не подтверждается ключом релизов', 'BOOTSTRAP_TRUST_REFUSED'),
    ('bootstrap: STOP: TEST требует отдельный доверенный ключ', 'BOOTSTRAP_TRUST_REFUSED'),
    ('bootstrap: STOP: небезопасное имя в архиве RELEASE', 'BOOTSTRAP_ARCHIVE_REFUSED'),
    ('bootstrap: STOP: архив превышает допустимый объём', 'BOOTSTRAP_ARCHIVE_REFUSED'),
)
_ALL_TERMINAL_LINES = _TERMINAL_LINES + _WORKER_LINES
# Recognize only constant prefixes of Compose/Engine errors (never the suffix).
# The exact installer terminal reason remains mandatory for reporting any of them.
_COMPOSE_PREFIXES = (
    ('Error response from daemon: failed to create task for container:', 'O'),
    ('Error response from daemon: failed to create shim task:', 'O'),
    ('Error response from daemon: OCI runtime create failed:', 'O'),
    ('Error response from daemon: failed to set up container networking:', 'N'),
    ('Error response from daemon: driver failed programming external connectivity', 'N'),
    ('Error response from daemon: network ', 'N'),
    ('Error response from daemon: invalid mount config', 'M'),
    ('Error response from daemon: failed to mount ', 'M'),
    ('Error response from daemon: client version ', 'A'),
    ('dependency failed to start: container ', 'H'),
    ('Error response from daemon:', 'D'),
)
_RUNTIME_KINDS = frozenset({'INSTALLER_BACKEND_UP', 'INSTALLER_BACKEND_STOP'})
_COMPOSE_OUTCOMES = (
    (rb'container [a-z0-9._-]{1,128} exited \([0-9]{1,3}\)', 'E'),
    (rb'container [a-z0-9._-]{1,128} is unhealthy', 'U'),
    (rb'container [a-z0-9._-]{1,128} has no healthcheck configured', 'S'),
    (rb'context canceled', 'K'),
    (rb'context deadline exceeded', 'T'),
    (rb'hc-ui-update-[0-9a-f]{12} is missing dependency (?:db|backend|preview-worker)', 'L'),
    (rb'(?:application not healthy after [0-9hms.]{1,24}|timeout waiting for dependencies)', 'W'),
)
_COMPOSE_CODES = (frozenset(c for _, c in _COMPOSE_PREFIXES + _COMPOSE_OUTCOMES) | {'-'})
# Strip only the whitelisted CSI decoration used by the progress painter.
_CSI = re.compile(rb'\x1b\[[0-9;?]{0,20}[A-HJKSTfhlmsu]')
_FRAME_CAP = 1024
_COMPOSE_PRECEDENCE = {'-':0,'K':1,'T':1,'D':1,'W':2,'H':2,
                       'A':3,'N':3,'M':3,'O':3,'E':3,'L':3,'U':3,'S':3}


_BUDGET = 2 * 1024 * 1024
_CHUNK = 4096


def accept(detail, kind):
    """Validate a received pair without coercing types or displaying input."""
    if type(detail) is not str or type(kind) is not str or detail not in STAGES:
        return False
    return (kind in _GENERIC
            or (detail == 'GUEST_MEMORY' and kind == 'MEMORY_INSUFFICIENT')
            or (detail in _TERMINAL and
                (kind == 'UNEXPECTED_EOF' or any(kind == value for _, value in _TERMINAL_LINES)))
            or (detail in _WORKER and any(kind == value for _, value in _WORKER_LINES))
            or (detail in _BOOTSTRAP and any(kind == value for _, value in _BOOTSTRAP_LINES)))


class InstallFailure(Exception):
    """Only the fixed pair survives, never child command, data, or output."""
    def __init__(self, stage, kind):
        if not accept(stage, kind):
            raise ValueError('invalid installation diagnostic')
        super().__init__(stage, kind)
        self.compose = '-'
        self.stock_exit = None
        self.started_at = None
        self.startup = None

    @property
    def stage(self):
        return self.args[0]

    @property
    def kind(self):
        return self.args[1]


def needs_runtime(error):
    return type(error) is InstallFailure and error.stage == 'PROMPT_PASSWORD' and error.kind in _RUNTIME_KINDS


def event(error, runtime=None, startup=None):
    if type(error) is not InstallFailure or len(error.args) != 2 or not accept(*error.args):
        raise ValueError('invalid installation diagnostic')
    result = {'stage': 'INSTALL_A', 'installPhase': error.stage, 'kind': error.kind}
    if needs_runtime(error):
        # Validate locally and again on the outer supervisor before any logging.
        runtime_summary(error.compose, runtime)
        result['compose'] = error.compose
        if runtime is not None:
            result['runtime'] = runtime
        if startup is not None:
            startup_summary(startup)
            result['startup'] = startup
    elif runtime is not None or startup is not None:
        raise ValueError('invalid installation diagnostic')
    return result


class _ExactLines:
    """Streaming matcher. Retains only positions and subsets of known constants."""
    def __init__(self, lines, prefixes=()):
        self._known = tuple((known, kind, False) for line, kind in lines
                            for known in (line.encode('utf-8'), line.encode('utf-8') + b'\r'))
        self._known += tuple((line.encode('utf-8'), kind, True) for line, kind in prefixes)
        self._candidates = self._known
        self._position = 0
        self._remaining = _BUDGET
        self._hits = set()

    def write(self, data):
        if type(data) not in (str, bytes):
            return
        text = type(data) is str
        for start in range(0, len(data), _CHUNK):
            if not self._remaining:
                break
            block = data[start:start + _CHUNK]
            if text:
                # A non-UTF-8 surrogate can never match an exact stock line.
                block = block.encode('utf-8', 'surrogatepass')
            block = block[:self._remaining]
            self._remaining -= len(block)
            self._scan(block)

    def _scan(self, block):
        i = 0
        while i < len(block):
            newline = block.find(b'\n', i)
            end = len(block) if newline == -1 else newline
            if self._candidates:
                length = end - i
                pos = self._position
                fragment = block[i:end]
                self._candidates = tuple(
                    (known, kind, prefix) for known, kind, prefix in self._candidates
                    if ((prefix and (pos >= len(known)
                          or known.startswith(fragment[:len(known)-pos], pos)))
                        or (not prefix and pos + length <= len(known) and known.startswith(fragment, pos)))
                )
                self._position += length
            if newline == -1:
                return
            self._hits.update(kind for known, kind, prefix in self._candidates
                              if len(known) == self._position or (prefix and len(known) < self._position))
            self._candidates = self._known
            self._position = 0
            i = newline + 1

    def flush(self):
        # Called at arbitrary PTY chunk boundaries. It does not complete a line.
        return None

    def _pick(self, lines):
        return next((kind for _, kind in lines if kind in self._hits), None)


class _TerminalOutcome:
    """One bounded private in-flight frame only; retains no completed input."""
    def __init__(self):
        self._partial = bytearray()
        self._overlong = False
        self._left = _BUDGET
        self.code = '-'

    def write(self, data):
        if type(data) not in (str, bytes) or not self._left:
            return
        for start in range(0, min(len(data), self._left), _CHUNK):
            if not self._left:
                break
            block = data[start:start+_CHUNK]
            if type(block) is str:
                block = block.encode('utf-8', 'surrogatepass')
            block = block[:self._left]
            self._left -= len(block)
            for i, part in enumerate(block.replace(b'\r', b'\n').split(b'\n')):
                if i:
                    if not self._overlong and self._partial:
                        self._classify()
                    self._partial.clear()
                    self._overlong = False
                if len(self._partial)+len(part) > _FRAME_CAP:
                    self._partial.clear()
                    self._overlong = True
                if not self._overlong:
                    self._partial.extend(part)

    def _classify(self):
        line = _CSI.sub(b'', self._partial).strip()
        if b'\x1b' in line:
            return
        line = line.removeprefix(b'Error: ')
        for form, code in _COMPOSE_OUTCOMES:
            if re.fullmatch(form, line):
                if _COMPOSE_PRECEDENCE[code] >= _COMPOSE_PRECEDENCE[self.code]:
                    self.code = code
                return
        for text, code in _COMPOSE_PREFIXES:
            if line.startswith(text.encode('ascii')):
                if _COMPOSE_PRECEDENCE[code] >= _COMPOSE_PRECEDENCE[self.code]:
                    self.code = code
                return

    def discard(self):
        self._partial.clear()


class Capture(_ExactLines):
    """Supply only as pexpect logfile_read, never logfile or logfile_send."""
    def __init__(self):
        super().__init__(_ALL_TERMINAL_LINES)
        self._outcome = _TerminalOutcome()

    def write(self, data):
        super().write(data)
        self._outcome.write(data)

    def compose_reason(self):
        self._outcome.discard()
        return self._outcome.code


def _classify(stage, error, capture):
    if type(capture) is Capture and stage in _TERMINAL | _WORKER:
        known = capture._pick(_TERMINAL_LINES if stage in _TERMINAL else _WORKER_LINES)
        if known is not None:
            return known
    if isinstance(error, subprocess.CalledProcessError):
        if stage in _BOOTSTRAP:
            log = _ExactLines(_BOOTSTRAP_LINES)
            log.write(error.stderr)
            known = log._pick(_BOOTSTRAP_LINES)
            if known is not None:
                return known
        return 'COMMAND_FAILED'
    cls = type(error)
    pexpect_class = cls.__module__ == 'pexpect.exceptions'
    if isinstance(error, (subprocess.TimeoutExpired, TimeoutError)) or (
        pexpect_class and cls.__name__ == 'TIMEOUT'
    ):
        return 'TIMEOUT'
    if stage in _TERMINAL and pexpect_class and cls.__name__ == 'EOF':
        return 'UNEXPECTED_EOF'
    if isinstance(error, FileNotFoundError):
        return 'MISSING_FILE'
    if isinstance(error, PermissionError):
        return 'PERMISSION_DENIED'
    if isinstance(error, OSError):
        return 'IO_ERROR'
    if isinstance(error, (ValueError, KeyError)):
        return 'REFUSED'
    if isinstance(error, AssertionError):
        return 'ASSERTION_FAILED'
    return 'UNEXPECTED'


@contextmanager
def phase(stage, capture=None):
    if type(stage) is not str or stage not in STAGES:
        raise ValueError('invalid installation diagnostic phase')
    try:
        yield
    except InstallFailure:
        raise
    except Exception as error:
        kind = _classify(stage, error, capture)
    else:
        return
    # Deliberately raise out of the except block to avoid carrying child exceptions
    # in __context__, including pexpect's TTY buffer and subprocess stderr.
    try:
        typed = InstallFailure(stage, kind)
        if needs_runtime(typed) and type(capture) is Capture:
            typed.compose = capture.compose_reason()
        raise typed from None
    except InstallFailure as typed:
        # contextlib may still be unwinding the prior exception in its caller.
        typed.__context__ = None
        raise


# Read-only inspection of only the three initial Compose services, after exact
# signed installer failure and while the disposable guest still exists.
_ROLES = {'db':'D', 'preview-worker':'P', 'backend':'B'}
_STATES = {'created':'C', 'running':'R', 'paused':'P', 'restarting':'T',
           'exited':'X', 'dead':'D', 'removing':'J'}
_HEALTH = {'starting':'S', 'healthy':'H', 'unhealthy':'U', '-':'-'}
_DOCKER = ['/usr/bin/docker', '--config', '/etc/homecloud/docker',
           '--host', 'unix:///var/run/docker.sock']
_DOCKER_ENV = {'HOME':'/root', 'PATH':'/usr/sbin:/usr/bin:/sbin:/bin', 'LANG':'C.UTF-8'}
_PROJECT = re.compile(r'hc-ui-update-[0-9a-f]{12}')
_FORMAT = (
    '{{index .Config.Labels "com.docker.compose.project"}} '
    '{{index .Config.Labels "com.docker.compose.service"}} '
    '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}-{{end}} '
    '{{.State.ExitCode}} {{.State.OOMKilled}} {{if .State.Error}}true{{else}}false{{end}}'
)
_UNKNOWN = ('U', '-', '-', '-', '-')
_MISSING = ('N', '-', '-', '-', '-')
_GATE_FAILURE = ('STOP: HomeCloud startup disk gate', 'G')
_GATE_SUCCESS = ('PASS: HomeCloud startup disk gate', 'Y')
_FENCE_FAILURE = (
    'Linux non-root runtime required', 'Invalid fenced startup configuration',
    'Unsafe fenced storage root', 'Fenced storage root changed',
    'Required maintenance mount is missing', 'Unsafe maintenance directory',
    'Maintenance mount must be readonly', 'Maintenance startup is inhibited',
)
_LOG_LINES = {
    'db': (_GATE_FAILURE, ('PostgreSQL init process complete; ready for start up.', 'P'), _GATE_SUCCESS),
    'preview-worker': (('Preview worker unavailable', 'V'),),
    'backend': (_GATE_FAILURE, ('Error during migration run:', 'M'), ('STOP: backend bootstrap failed', 'B'),
                *((f'STOP: fenced backend startup failed: {msg}', 'F') for msg in _FENCE_FAILURE),
                _GATE_SUCCESS),
}


def _bounded_read(argv, limit, *, merge_stderr=False, deadline=5):
    """Bound time and bytes before use; no command or child data in failures."""
    try:
        proc = subprocess.Popen(argv, cwd='/', env=_DOCKER_ENV, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT if merge_stderr else subprocess.DEVNULL)
    except OSError:
        return None
    end = time.monotonic() + deadline
    data = bytearray()
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(proc.stdout, selectors.EVENT_READ)
            while time.monotonic() < end and selector.select(max(0, end-time.monotonic())):
                chunk = os.read(proc.stdout.fileno(), min(4096, limit+1-len(data)))
                if not chunk:
                    return bytes(data) if proc.wait(timeout=max(0, end-time.monotonic())) == 0 else None
                data.extend(chunk)
                if len(data) > limit:
                    return None
    except (OSError, subprocess.SubprocessError):
        return None
    finally:
        proc.stdout.close()
        if proc.poll() is None:
            try:
                proc.kill()
                proc.wait(timeout=1)
            except (OSError, subprocess.SubprocessError):
                pass
    return None


def _docker_read(args, limit, *, merge_stderr=False):
    return _bounded_read([*_DOCKER, *args], limit, merge_stderr=merge_stderr)


def _log_hint(role, output):
    matches = _ExactLines(_LOG_LINES[role])
    matches.write(output)
    known = matches._pick(_LOG_LINES[role]) or '-'
    if role == 'backend' and known != 'G' and type(output) is bytes:
        # Keep only category, never an address, errno detail, SQL or a line.
        for raw in output.splitlines():
            if len(raw) > _FRAME_CAP:
                continue
            line = _CSI.sub(b'', raw.strip())
            if re.fullmatch(rb'(?:Error: )?connect ECONNREFUSED (?:[0-9.]{3,15}|\[[a-fA-F0-9:]{2,45}\]):5432', line):
                return 'T'
            if re.fullmatch(rb'(?:Error: )?getaddrinfo (?:ENOTFOUND|EAI_AGAIN) db', line):
                return 'N'
    return known


def _observe(project, role):
    ids = _docker_read(('ps', '--all', '--quiet', '--no-trunc', '--filter',
                       'label=com.docker.compose.project='+project,
                       '--filter', 'label=com.docker.compose.service='+role,
                       '--filter', 'label=com.docker.compose.oneoff=False'), 1024)
    if ids == b'':
        return list(_MISSING)
    if not ids or not re.fullmatch(rb'[a-f0-9]{64}\n?', ids):
        return list(_UNKNOWN)
    cid = ids.decode('ascii').strip()
    state = _docker_read(('inspect', '--type', 'container', '--format', _FORMAT, cid), 1024)
    if not state:
        return list(_UNKNOWN)
    prefix = (project+' '+role+' ').encode('ascii')
    match = re.fullmatch(re.escape(prefix)+rb'([a-z]+) ([a-z-]+) ([0-9]{1,3}) (true|false) (true|false)\n?', state)
    if not match:
        return list(_UNKNOWN)
    status, health, raw_exit, oom, daemon_error = (x.decode('ascii') for x in match.groups())
    code = int(raw_exit)
    if status not in _STATES or health not in _HEALTH or code > 255:
        return list(_UNKNOWN)
    # stdout+stderr stay private and are converted only into complete stock markers.
    logs = _docker_read(('logs', '--tail', '32', cid), 64*1024, merge_stderr=True)
    tag = 'O' if oom == 'true' else 'D' if daemon_error == 'true' else '-'
    return [_STATES[status], _HEALTH[health], code, tag, _log_hint(role, logs)]


def collect_runtime(project):
    if type(project) is not str or not _PROJECT.fullmatch(project):
        raise ValueError('invalid installation diagnostic')
    return {role:_observe(project, role) for role in _ROLES}


def runtime_summary(compose, runtime):
    """Validate shapes, types and role-specific finite codes; never format input otherwise."""
    msg = 'invalid installation diagnostic'
    if type(compose) is not str or compose not in _COMPOSE_CODES:
        raise ValueError(msg)
    if runtime is None:
        return 'C:'+compose
    if type(runtime) is not dict or set(runtime) != set(_ROLES):
        raise ValueError(msg)
    fields = ['C:'+compose]
    for role, name in _ROLES.items():
        row = runtime[role]
        if type(row) is not list or len(row) != 5:
            raise ValueError(msg)
        state, health, code, error, marker = row
        hints = frozenset(c for _, c in _LOG_LINES[role]) | {'-'}
        if role == 'backend':
            hints |= {'T','N'}
        if tuple(row) not in (_MISSING, _UNKNOWN) and not (
            type(state) is str and state in _STATES.values()
            and type(health) is str and health in _HEALTH.values()
            and type(code) is int and 0 <= code <= 255
            and type(error) is str and error in ('-', 'O', 'D')
            and type(marker) is str and marker in hints
        ):
            raise ValueError(msg)
        fields.append(name+':'+'.'.join(str(part) for part in row))
    return ' '.join(fields)


# Only projections from the local rootful daemon are queried. No health log
# Output, inspect error text, image/argv/env dumps, IDs in receipts, or wall
# clock timestamps are printed. Historical labels are scoped to this guest.
_EVENT_FMT = (
    '{{.TimeNano}} {{.Action}} {{index .Actor.Attributes "com.docker.compose.project"}} '
    '{{index .Actor.Attributes "com.docker.compose.service"}} '
    '{{if index .Actor.Attributes "exitCode"}}{{index .Actor.Attributes "exitCode"}}{{else}}-{{end}}'
)
_META_FMT = (
    '{{index .Config.Labels "com.docker.compose.project"}} '
    '{{index .Config.Labels "com.docker.compose.service"}} {{.RestartCount}} '
    '{{if .State.Health}}{{range .State.Health.Log}}{{.ExitCode}},{{end}}{{end}}'
)
_EVENT_LIMIT = 65536
_PG_COMPLETE = re.compile(
    rb'([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})'
    rb'(?:\.([0-9]{1,9}))?Z PostgreSQL init process complete; ready for start up\.'
)


def _startup_trace(project, trace, pg):
    if (type(project) is not str or not _PROJECT.fullmatch(project) or
        type(trace) is not bytes or len(trace) > _EVENT_LIMIT):
        return None
    envelope = re.compile(
        rb'([0-9]{16,20}) (start|die|oom|health_status: (?:starting|healthy|unhealthy)) '
        + re.escape(project.encode('ascii')) + rb' backend (-|[0-9]{1,3})'
    )
    starts, exits, oom = [], [], False
    for line in trace.splitlines():
        m = envelope.fullmatch(line)
        if not m:
            continue
        stamp = int(m[1])
        if m[2] == b'start':
            starts.append(stamp)
        elif m[2] == b'die' and m[3] != b'-' and int(m[3]) <= 255:
            exits.append((stamp,int(m[3])))
        elif m[2] == b'oom':
            oom = True
    order = '-'
    if starts and type(pg) is bytes and len(pg) <= _EVENT_LIMIT:
        complete = []
        for line in pg.splitlines():
            m = _PG_COMPLETE.fullmatch(line)
            if not m:
                continue
            try:
                instant = datetime.datetime.strptime(m[1].decode('ascii'), '%Y-%m-%dT%H:%M:%S')
                complete.append(timegm(instant.utctimetuple())*10**9 + int((m[2] or b'0').ljust(9,b'0')))
            except (ValueError, OverflowError):
                continue
        if len(complete) == 1:
            order = 'B' if min(starts) < complete[0] else 'A' if min(starts) > complete[0] else '='
    return min(len(starts),99), max(exits)[1] if exits else None, order, oom


def _role_id(project, role):
    ids = _docker_read(('ps', '--all', '--quiet', '--no-trunc', '--filter',
                       'label=com.docker.compose.project='+project, '--filter',
                       'label=com.docker.compose.service='+role, '--filter',
                       'label=com.docker.compose.oneoff=False'), 1024)
    if ids and re.fullmatch(rb'[a-f0-9]{64}\n?', ids):
        return ids.decode('ascii').strip()
    return None


def startup_observation(project, started_at, stock_exit):
    if type(project) is not str or not _PROJECT.fullmatch(project):
        raise ValueError('invalid installation diagnostic')
    if stock_exit is not None and (type(stock_exit) is not int or not 0 <= stock_exit <= 255):
        stock_exit = None
    event_start, last_die, restarts, health_exit, order, oom = None,None,None,None,'-',False
    now = time.time()
    if type(started_at) is int and 0 <= now-started_at <= 1500:
        data = _docker_read(('events','--since',str(started_at),'--until',f'{now:.6f}',
            '--filter','type=container','--filter','label=com.docker.compose.project='+project,
            '--filter','label=com.docker.compose.service=backend','--filter','event=start',
            '--filter','event=die','--filter','event=oom','--filter','event=health_status',
            '--format',_EVENT_FMT),_EVENT_LIMIT)
        db = _role_id(project,'db')
        logs = (_docker_read(('logs','--tail','48','--timestamps','--since',str(started_at),db),
                             _EVENT_LIMIT,merge_stderr=True) if db else None)
        parsed = _startup_trace(project,data,logs)
        if parsed is not None:
            event_start,last_die,order,oom = parsed
    backend = _role_id(project,'backend')
    if backend:
        data = _docker_read(('inspect','--type','container','--format',_META_FMT,backend),1024)
        match = re.fullmatch(re.escape((project+' backend ').encode('ascii'))+
                             rb'([0-9]{1,10}) ((?:-?[0-9]{1,3},){0,5})\n?',data or b'')
        if match:
            restarts = min(99,int(match[1]))
            exits = match[2].rstrip(b',').split(b',')
            if exits[-1] and 0 <= int(exits[-1]) <= 255:
                health_exit = int(exits[-1])
    return [stock_exit,event_start,last_die,restarts,health_exit,order,oom]


def startup_summary(row):
    if (type(row) is not list or len(row) != 7
        or any(x is not None and (type(x) is not int or not 0 <= x <= maximum)
               for x, maximum in zip(row[:5],(255,99,255,99,255),strict=True))
        or type(row[5]) is not str or row[5] not in ('A','B','-','=')
        or type(row[6]) is not bool):
        raise ValueError('invalid installation diagnostic')
    def item(x):
        return '-' if x is None else str(x)
    order = 'S' if row[5] == '=' else row[5]
    return 'Q:'+item(row[0])+' K:'+'.'.join([*(item(x) for x in row[1:5]),order,'O' if row[6] else '-'])
