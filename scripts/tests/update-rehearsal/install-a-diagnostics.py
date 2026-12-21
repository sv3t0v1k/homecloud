#!/usr/bin/env python3
"""Closed diagnostics for signed disposable A installation. Never relay child output."""
from contextlib import contextmanager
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
_COMPOSE_CODES = frozenset(code for _, code in _COMPOSE_PREFIXES) | {'-'}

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

    @property
    def stage(self):
        return self.args[0]

    @property
    def kind(self):
        return self.args[1]


def needs_runtime(error):
    return type(error) is InstallFailure and error.stage == 'PROMPT_PASSWORD' and error.kind in _RUNTIME_KINDS


def event(error, runtime=None):
    if type(error) is not InstallFailure or len(error.args) != 2 or not accept(*error.args):
        raise ValueError('invalid installation diagnostic')
    result = {'stage': 'INSTALL_A', 'installPhase': error.stage, 'kind': error.kind}
    if needs_runtime(error):
        # Validate locally and again on the outer supervisor before any logging.
        runtime_summary(error.compose, runtime)
        result['compose'] = error.compose
        if runtime is not None:
            result['runtime'] = runtime
    elif runtime is not None:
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


class Capture(_ExactLines):
    """Supply only as pexpect logfile_read, never logfile or logfile_send."""
    def __init__(self):
        super().__init__(_ALL_TERMINAL_LINES, _COMPOSE_PREFIXES)

    def compose_reason(self):
        return self._pick(_COMPOSE_PREFIXES) or '-'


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
    return matches._pick(_LOG_LINES[role]) or '-'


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
