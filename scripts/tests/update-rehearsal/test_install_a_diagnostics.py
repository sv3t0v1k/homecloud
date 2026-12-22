#!/usr/bin/env python3
"""Offline tests for the disposable signed A installation diagnostic boundary."""
import json
from pathlib import Path
import runpy
import subprocess
import unittest

D = runpy.run_path(str(Path(__file__).with_name('install-a-diagnostics.py')))
Capture, phase = D['Capture'], D['phase']
Failure, event, accept = D['InstallFailure'], D['event'], D['accept']
MEMORY = 'STOP: Требуются установленная RAM 8 GiB и >=2 GiB доступно перед стартом'
GENERIC_PREFLIGHT = 'STOP install: preflight отказал'
CATALOGUE = 'bootstrap: STOP: подписанный каталог недоступен или не прошёл проверку'
UNITS = '    предупреждение: systemd-юниты не включены — сервер работает, но'
PRIVATE = 'example-private-value-never-in-event'


def pexpect_error(name):
    return type(name, (Exception,), {'__module__': 'pexpect.exceptions'})(PRIVATE)


class InstallDiagnostics(unittest.TestCase):
    def failure(self, name, exc, capture=None):
        with self.assertRaises(Failure) as raised:
            with phase(name, capture):
                raise exc
        return raised.exception

    def test_exact_typed_shape_and_secretless_exception(self):
        exc = self.failure('PROMPT_EMAIL', pexpect_error('EOF'))
        self.assertEqual(exc.args, ('PROMPT_EMAIL', 'UNEXPECTED_EOF'))
        self.assertIsNone(exc.__cause__)
        self.assertIsNone(exc.__context__)
        marker = event(exc)
        self.assertEqual(marker, {'stage': 'INSTALL_A', 'installPhase': 'PROMPT_EMAIL',
                                  'kind': 'UNEXPECTED_EOF'})
        self.assertNotIn(PRIVATE, json.dumps(marker) + repr(exc))

    def test_fragmented_crlf_exact_memory_line_overrides_generic_preflight(self):
        cap = Capture()
        raw = (PRIVATE + '\r\n' + MEMORY + '\r\n' + GENERIC_PREFLIGHT + '\r\n').encode()
        for i in range(0, len(raw), 3):
            cap.write(raw[i:i + 3])
        cap.flush()
        self.assertEqual(event(self.failure('PROMPT_PASSWORD', pexpect_error('EOF'), cap))['kind'],
                         'PREFLIGHT_MEMORY')
        self.assertNotIn(PRIVATE, repr(vars(cap)))

    def test_never_match_prefix_suffix_or_unterminated_line(self):
        for raw in ('a ' + MEMORY + '\n', MEMORY + ' ' + PRIVATE + '\n',
                    MEMORY + '\rgarbage\n', MEMORY, ('x' * 4096) + MEMORY + '\n'):
            cap = Capture()
            cap.write(raw)
            self.assertEqual(event(self.failure('INSTALLER_EXIT', ValueError(PRIVATE), cap))['kind'],
                             'REFUSED')

    def test_exact_stock_install_reason_without_sensitive_output(self):
        cap = Capture()
        cap.write(PRIVATE + '\nSTOP install: генерация отклонена\n')
        self.assertEqual(event(self.failure('PROMPT_PASSWORD', pexpect_error('EOF'), cap))['kind'],
                         'INSTALLER_GENERATE')

    def test_capture_parsing_is_bounded_and_never_uses_an_overflow_suffix(self):
        cap = Capture()
        cap.write(b'x' * (2 * 1024 * 1024) + b'\n' + MEMORY.encode() + b'\n')
        cap.write(GENERIC_PREFLIGHT + '\n')
        self.assertEqual(event(self.failure('INSTALLER_EXIT', ValueError(PRIVATE), cap))['kind'],
                         'REFUSED')
        self.assertLess(len(repr(vars(cap))), 16 * 1024)

    def test_worker_specific_warnings_are_only_applied_to_worker_checks(self):
        cap = Capture()
        cap.write(UNITS + '\n')
        err = subprocess.CalledProcessError(1, ('systemctl', PRIVATE))
        self.assertEqual(event(self.failure('WORKER_ARCHIVE_TIMER', err, cap))['kind'], 'SYSTEMD_ENABLE')
        self.assertEqual(event(self.failure('PROMPT_REPEAT', err, cap))['kind'], 'COMMAND_FAILED')
        self.assertFalse(accept('PROMPT_REPEAT', 'SYSTEMD_ENABLE'))

    def test_only_fetch_and_local_verify_inspect_stderr_for_exact_markers(self):
        err = subprocess.CalledProcessError(1, (PRIVATE,), output=CATALOGUE.encode() + b'\n',
                                           stderr=(PRIVATE + '\n' + CATALOGUE + '\r\n').encode())
        for stage in ('FETCH', 'VERIFY_LOCAL'):
            self.assertEqual(event(self.failure(stage, err))['kind'], 'BOOTSTRAP_CATALOGUE_REFUSED')
        self.assertEqual(event(self.failure('ANSWERS', err))['kind'], 'COMMAND_FAILED')
        self.assertNotIn(PRIVATE, repr(self.failure('FETCH', err)))
        err.stderr = CATALOGUE.encode() + b' suffix\n'
        self.assertEqual(event(self.failure('FETCH', err))['kind'], 'COMMAND_FAILED')
        fake = subprocess.CalledProcessError(1, (PRIVATE,), output=CATALOGUE.encode() + b'\n')
        self.assertEqual(event(self.failure('FETCH', fake))['kind'], 'COMMAND_FAILED')

    def test_bootstrap_inspection_is_bounded(self):
        raw = b'x' * (2 * 1024 * 1024) + b'\n' + CATALOGUE.encode() + b'\n'
        err = subprocess.CalledProcessError(1, (PRIVATE,), stderr=raw)
        self.assertEqual(event(self.failure('FETCH', err))['kind'], 'COMMAND_FAILED')

    def test_exception_classes_are_categorized_without_pexpect_import(self):
        errors = [(pexpect_error('TIMEOUT'), 'TIMEOUT'),
                  (subprocess.TimeoutExpired((PRIVATE,), 1, stderr=PRIVATE), 'TIMEOUT'),
                  (FileNotFoundError(PRIVATE), 'MISSING_FILE'),
                  (PermissionError(PRIVATE), 'PERMISSION_DENIED'),
                  (OSError(PRIVATE), 'IO_ERROR'),
                  (AssertionError(PRIVATE), 'ASSERTION_FAILED'),
                  (RuntimeError(PRIVATE), 'UNEXPECTED')]
        for err, kind in errors:
            with self.subTest(kind=kind):
                self.assertEqual(event(self.failure('PROMPT_PASSWORD', err))['kind'], kind)
        other = type('EOF', (Exception,), {'__module__': 'not.pexpect'})(PRIVATE)
        self.assertEqual(event(self.failure('PROMPT_PASSWORD', other))['kind'], 'UNEXPECTED')

    def test_closed_specific_pairs_and_passthrough(self):
        self.assertTrue(accept('GUEST_MEMORY', 'MEMORY_INSUFFICIENT'))
        self.assertFalse(accept('PREFLIGHT', 'MEMORY_INSUFFICIENT'))
        self.assertFalse(accept('ANSWER', 'REFUSED'))
        self.assertFalse(accept('FETCH', ['TIMEOUT']))
        self.assertFalse(accept([], 'TIMEOUT'))
        self.assertFalse(accept('FETCH', 'INSTALLER_GENERATE'))
        self.assertFalse(accept('FETCH', PRIVATE))
        with self.assertRaises(ValueError):
            Failure('FETCH', PRIVATE)
        with self.assertRaises(ValueError):
            with phase(PRIVATE):
                self.fail('unexpected execution')
        fault = Failure('GUEST_MEMORY', 'MEMORY_INSUFFICIENT')
        self.assertIs(self.failure('GUEST_MEMORY', fault), fault)
        with phase('VERIFY_LOCAL'):
            pass

if __name__ == '__main__':
    unittest.main(verbosity=2)
