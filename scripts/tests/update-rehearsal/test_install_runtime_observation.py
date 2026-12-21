#!/usr/bin/env python3
"""Offline tests for a bounded, password-free stock startup failure report."""
import importlib.util
import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent


def module(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE/file)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


outer = module('failure_evidence_outer', 'signed-guest-host.py')
guest = module('failure_evidence_guest', 'guest.py')
d = outer.diagnostics
SECRET = 'SYNTHETIC_TTY_SECRET_71twPA'
PROJECT = 'hc-ui-update-abcdef123456'
CID = '8a2b' * 16
UP = 'STOP install: подготовка backend отклонена'
STOP = 'STOP install: не удалось остановить backend'
GATE_DENIED = b'STOP: HomeCloud startup disk gate\n'
GATE_PASSED = b'PASS: HomeCloud startup disk gate\n'


class RuntimeObservation(unittest.TestCase):
    def event(self, terminal, stage='PROMPT_PASSWORD'):
        cap = d.Capture()
        line = terminal.encode()
        for i in range(0, len(line), 7):
            cap.write(line[i:i+7])
        try:
            with d.phase(stage, cap):
                raise ValueError(SECRET)
        except d.InstallFailure as failure:
            return failure, cap
        self.fail('missing refusal')

    def test_exact_up_and_stop_keep_distinct_enums(self):
        for terminal, expected in ((UP, 'INSTALLER_BACKEND_UP'), (STOP, 'INSTALLER_BACKEND_STOP')):
            with self.subTest(expected=expected):
                error, cap = self.event(SECRET+'\r\n'+terminal+'\r\n')
                self.assertEqual(error.kind, expected)
                self.assertTrue(d.needs_runtime(error))
                self.assertEqual(cap.compose_reason(), '-')
                self.assertNotIn(SECRET, repr(vars(cap)) + repr(error))

    def test_daemon_reason_is_closed_and_streaming(self):
        for message, code in (
            ('Error response from daemon: failed to create task for container: ', 'O'),
            ('Error response from daemon: failed to set up container networking: ', 'N'),
            ('Error response from daemon: invalid mount config for type "bind": ', 'M'),
            ('Error response from daemon: client version ', 'A'),
            ('dependency failed to start: container ', 'H'),
            ('Error response from daemon: other ', 'D')
        ):
            with self.subTest(code=code):
                error, cap = self.event(message+SECRET+'\r\n'+UP+'\n')
                self.assertEqual(cap.compose_reason(), code)
                self.assertEqual(error.compose, code)
                self.assertNotIn(SECRET, repr(vars(cap)) + repr(vars(error)))
        error, cap = self.event('untrusted '+UP+'\r\n'+SECRET)
        self.assertFalse(d.needs_runtime(error))
        self.assertEqual(cap.compose_reason(), '-')

    def test_no_runtime_queries_outside_install_phase_or_without_vm_identity(self):
        error, _ = self.event('STOP install: preflight отказал\n')
        with patch.object(guest, 'cmd') as command, patch.object(guest.INSTALL, 'collect_runtime') as query:
            self.assertIsNone(guest.install_runtime(error, {'mode':'install-a-only'}))
            command.assert_not_called()
            query.assert_not_called()
        error, _ = self.event(UP+'\n')
        error = guest.INSTALL.InstallFailure('PROMPT_PASSWORD', 'INSTALLER_BACKEND_UP')
        p = outer.plan('abcdef123456', 'guest-install-a', 'f153b5680e8be2b7f2ac13a3df7ed41c16e21f48')
        with patch.object(guest, 'txt', return_value='none'), patch.object(guest.INSTALL, 'collect_runtime') as query:
            self.assertIsNone(guest.install_runtime(error, p))
            query.assert_not_called()
        with patch.object(guest, 'assert_vm') as identity, patch.object(guest, 'txt', return_value='kvm'), \
             patch.object(guest.os, 'geteuid', return_value=0), \
             patch.object(guest.Path, 'read_text', side_effect=['hc-abcdef123456','systemd\n']), \
             patch.object(guest.INSTALL, 'collect_runtime', return_value={}) as query:
            guest.install_runtime(error, p)
            identity.assert_called_once()
            query.assert_called_once_with(PROJECT)

    def test_collects_only_fixed_local_project_and_service_matches(self):
        found = {"db":"db", "preview-worker":"preview-worker", "backend":"backend"}
        calls = []

        def read(args, limit, *, merge_stderr=False):
            calls.append((args, limit, merge_stderr))
            if args[0] == 'ps':
                filters = [item for item in args if item.startswith('label=')]
                self.assertEqual(filters[0], 'label=com.docker.compose.project='+PROJECT)
                role = filters[1].split('=')[-1]
                self.assertIn(role, found)
                return (CID+'\n').encode() if role == 'backend' else b''
            if args[0] == 'inspect':
                marker = args[-2]
                self.assertIn('.State.ExitCode', marker)
                self.assertNotIn('.Config.Env', marker)
                self.assertEqual(args[-1], CID)
                self.assertFalse(merge_stderr)
                return (PROJECT+' backend restarting unhealthy 1 false false\n').encode()
            self.assertEqual(args, ('logs', '--tail', '32', CID))
            self.assertTrue(merge_stderr)
            return GATE_PASSED+SECRET.encode()+b'\n'+GATE_DENIED

        with patch.object(d, '_docker_read', side_effect=read):
            snapshot = d.collect_runtime(PROJECT)
        self.assertEqual(snapshot, {'db':['N','-','-','-','-'],
                                    'preview-worker':['N','-','-','-','-'],
                                    'backend':['T','U',1,'-','G']})
        self.assertNotIn(SECRET, json.dumps(snapshot))
        self.assertEqual(len(calls), 5)
        with patch.object(d, '_docker_read') as probe:
            with self.assertRaises(ValueError):
                d.collect_runtime('some-existing-production-project')
            probe.assert_not_called()

    def test_bad_ids_ambiguous_containers_or_label_mismatch_are_not_inspected(self):
        for listing in (b'--help', (CID+'\n'+CID+'\n').encode(), SECRET.encode(), None):
            with self.subTest(listing=listing), patch.object(d, '_docker_read', return_value=listing) as query:
                snap = d.collect_runtime(PROJECT)
                self.assertEqual(len(query.call_args_list), 3)
                self.assertTrue(all(call.args[0][0] == 'ps' for call in query.call_args_list))
                self.assertTrue(all(value[0] == 'U' for value in snap.values()))
        with patch.object(d, '_docker_read', side_effect=[(CID+'\n').encode(),
                                                          b'wrong db running healthy 0 false false',
                                                          b'', b'']) as query:
            snap = d.collect_runtime(PROJECT)
            self.assertEqual(snap['db'][0], 'U')
            self.assertNotIn('wrong', json.dumps(snap))
            self.assertNotIn('logs', repr(query.call_args_list))

    def test_extracts_only_verified_stock_markers_not_log_substrings(self):
        for role, log, hint in (
            ('db', GATE_DENIED, 'G'),
            ('db', b'\nPostgreSQL init process complete; ready for start up.\n', 'P'),
            ('backend', GATE_PASSED, 'Y'),
            ('backend', b'STOP: backend bootstrap failed\n', 'B'),
            ('backend', b'Error during migration run:\n', 'M'),
            ('backend', b'STOP: fenced backend startup failed: Unsafe fenced storage root\n', 'F'),
            ('preview-worker', b'Preview worker unavailable\n', 'V'),
            ('backend', GATE_DENIED.rstrip() + b' extra:' + SECRET.encode() + b'\n', '-'),
            ('db', b'preview-app ' + GATE_DENIED, '-'),
            ('preview-worker', GATE_DENIED, '-'),
        ):
            with self.subTest(hint=hint):
                self.assertEqual(d._log_hint(role, log), hint)

    def test_timeout_and_output_cap_leave_no_raw_error_to_caller(self):
        argv = [sys.executable, '-c']
        start = time.monotonic()
        self.assertIsNone(d._bounded_read(argv + ['import time; time.sleep(20)'], 1024, deadline=0.15))
        self.assertLess(time.monotonic()-start, 3)
        self.assertIsNone(d._bounded_read(argv + ['print("x"*2048)'], 1024))
        self.assertEqual(d._bounded_read(argv + ['print("test")'], 128), b'test\n')
        self.assertIsNone(d._bounded_read(argv + ['raise ValueError("'+SECRET+'")'], 128))

    def test_stop_refusals_surface_readable_fixed_summary_only(self):
        error, _ = self.event('Error response from daemon: invalid mount config: '+SECRET+'\n'+UP+'\n')
        snapshot = {'db':['R','H',0,'-','P'], 'preview-worker':['N','-','-','-','-'],
                    'backend':['X','-',255,'O','G']}
        report = {'phase':'STOP', **d.event(error, snapshot)}
        host = [{'phase':'HOST_READY'}]
        with self.assertRaisesRegex(ValueError, 'BACKEND_UP; C:M D:R.H.0.-.P P:N.-.-.-.- B:X.-.255.O.G') as caught:
            outer.accepted(report, 'guest-install-a', host, None)
        self.assertRegex(str(caught.exception), r'^[A-Za-z0-9 _,.;:-]{1,120}$')
        self.assertNotIn(SECRET, json.dumps(report))
        for forged in (dict(report, compose=SECRET),
                       dict(report, runtime={'db':[SECRET]}),
                       dict(report, runtime=dict(snapshot, backend=['X','-',True,'D','G'])),
                       dict(report, runtime=dict(snapshot, backend=['X','-',1,'D','V'])),
                       dict(report, runtime=dict(snapshot, backend=['X','-',256,'D','G'])),
                       dict(report, runtime=dict(snapshot, extra=['N','-','-','-','-'])),
                       dict(report, kind='INSTALLER_GENERATE')):
            with self.subTest(forged=forged), self.assertRaisesRegex(ValueError, '^malformed refusal$'):
                outer.accepted(forged, 'guest-install-a', host, None)
        with self.assertRaisesRegex(ValueError, '^malformed refusal$'):
            outer.accepted(report, 'guest-preflight', host, None)
        with self.assertRaisesRegex(ValueError, '^malformed refusal$'):
            outer.accepted(report, 'guest-install-a', [], None)
        with self.assertRaisesRegex(ValueError, 'BACKEND_UP; C:M'):
            outer.accepted({'phase':'STOP', **d.event(error)}, 'guest-install-a', host, None)


if __name__ == '__main__':
    unittest.main(verbosity=2)
