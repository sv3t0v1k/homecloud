#!/usr/bin/env python3
"""Closed diagnostics for signed disposable A installation. Never relay child output."""
from contextlib import contextmanager
import subprocess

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
    ('STOP install: подготовка backend отклонена', 'INSTALLER_BACKEND'),
    ('STOP install: не удалось остановить backend', 'INSTALLER_BACKEND'),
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

    @property
    def stage(self):
        return self.args[0]

    @property
    def kind(self):
        return self.args[1]


def event(error):
    if type(error) is not InstallFailure or len(error.args) != 2 or not accept(*error.args):
        raise ValueError('invalid installation diagnostic')
    return {'stage': 'INSTALL_A', 'installPhase': error.stage, 'kind': error.kind}


class _ExactLines:
    """Streaming matcher. Retains only positions and subsets of known constants."""
    def __init__(self, lines):
        self._known = tuple((known, kind) for line, kind in lines
                            for known in (line.encode('utf-8'), line.encode('utf-8') + b'\r'))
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
                    (known, kind) for known, kind in self._candidates
                    if pos + length <= len(known) and known.startswith(fragment, pos)
                )
                self._position += length
            if newline == -1:
                return
            self._hits.update(kind for known, kind in self._candidates if len(known) == self._position)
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
        super().__init__(_ALL_TERMINAL_LINES)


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
        raise InstallFailure(stage, kind) from None
    except InstallFailure as typed:
        # contextlib may still be unwinding the prior exception in its caller.
        typed.__context__ = None
        raise
