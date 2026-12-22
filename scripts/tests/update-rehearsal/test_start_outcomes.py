#!/usr/bin/env python3
"""Sanitized outcomes for a failed stock Compose startup, no Docker daemon."""
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
PROJECT = 'hc-ui-update-abcdef123456'
PRIVATE = 'NEVER-display-password-1.D'
BASE = 'STOP install: подготовка backend отклонена'
CID = 'a4'*32


def load(name, file):
    s = importlib.util.spec_from_file_location(name,HERE/file)
    m = importlib.util.module_from_spec(s)
    s.loader.exec_module(m)
    return m


o = load('outer_outcomes','signed-guest-host.py')
d = o.diagnostics


class Outcomes(unittest.TestCase):
    def make_refusal(self, raw):
        cap=d.Capture()
        for i in range(0,len(raw),5):
            cap.write(raw[i:i+5])
        try:
            with d.phase('PROMPT_PASSWORD',cap):
                raise ValueError(PRIVATE)
        except d.InstallFailure as error:
            return error,cap

    def test_exact_pinned_compose_lines_even_with_known_ansi_codes(self):
        for line,expected in (
            (f'\x1b[?25hcontainer {PROJECT}-backend-1 exited (1)\x1b[0m','E'),
            (f'container {PROJECT}-preview-worker-1 is unhealthy','U'),
            (f'container {PROJECT}-db-1 has no healthcheck configured','S'),
            (f'{PROJECT} is missing dependency backend','L'),
            ('application not healthy after 3m0s','W'),
            ('timeout waiting for dependencies','W'),
            ('context canceled','K'),
            ('context deadline exceeded','T'),
            ('Error response from daemon: client version 1.99 is too new. Maximum supported API version is 1.50','A'),
            (f'\x1b[2KError response from daemon: failed to create task for container: {PRIVATE}','O'),
            (f'a container {PROJECT}-backend-1 exited (1)','-'),
            (f'container {PROJECT}-db-1 is unhealthy {PRIVATE}','-'),
        ):
            with self.subTest(expected=expected):
                err,cap=self.make_refusal((line+'\r\n'+BASE+'\r\n').encode())
                self.assertEqual(err.compose,expected)
                self.assertNotIn(PRIVATE,repr(vars(cap))+repr(vars(err)))
    def test_over_limit_and_incomplete_output_never_becomes_a_hint(self):
        oops=f'container {PROJECT}-backend-1 exited (89)'
        a=d.Capture()
        a.write(('x'*1500+oops+'\n'+BASE+'\n'+oops).encode())
        self.assertEqual(a.compose_reason(),'-')
        a=d.Capture()
        a.write(('\x1b[0z'+oops+'\n'+BASE+'\n').encode())
        self.assertEqual(a.compose_reason(),'-')
    def test_definitive_failure_survives_secondary_cancellation(self):
        outcome,_=self.make_refusal((f'container {PROJECT}-backend-1 exited (1)\n'
                                      'context canceled\n'+BASE+'\n').encode())
        self.assertEqual(outcome.compose,'E')

    def test_queries_selected_guest_only_without_raw_api_output(self):
        events=(f'1710000000000000000 start {PROJECT} backend -\n'
                f'1710000001000000000 die {PROJECT} backend 2\n').encode()
        pg=b'2024-03-09T16:00:01.500000000Z PostgreSQL init process complete; ready for start up.\n'
        meta=(PROJECT+' backend 7 0,1,1,\n').encode()
        with patch.object(d.time,'time',return_value=1710000003.25), patch.object(d,'_docker_read',
                side_effect=[events,(CID+'\n').encode(),pg,(CID+'\n').encode(),meta]) as read:
            self.assertEqual(d.startup_observation(PROJECT,1710000000,1),[1,1,2,7,1,'B',False])
            args=read.call_args_list[0].args[0]
            self.assertEqual(args[:5],('events','--since','1710000000','--until','1710000003.250000'))
            self.assertIn('label=com.docker.compose.project='+PROJECT,args)
            self.assertIn('label=com.docker.compose.service=backend',args)
            self.assertIn('event=oom',args)
            self.assertNotIn('.Actor.ID',args[-1])
            self.assertNotIn('.Config.Env',read.call_args_list[-1].args[0][-2])
            self.assertNotIn('.Output',read.call_args_list[-1].args[0][-2])
        with patch.object(d.time,'time',return_value=1710001501), patch.object(d,'_docker_read',
                return_value=None) as read:
            self.assertEqual(d.startup_observation(PROJECT,1710000000,None),[None,None,None,None,None,'-',False])
            self.assertTrue(all(call.args[0][0]!='events' for call in read.call_args_list))

    def test_connection_migration_and_preview_state_only_from_closed_markers(self):
        for log,result in ((f'Error: connect ECONNREFUSED 172.18.0.2:5432\n{PRIVATE}\n','T'),
                           ('Error during migration run:\n','M'),
                           ('Error: getaddrinfo ENOTFOUND db\n','N'),
                           ('Error: connect ECONNREFUSED 172.18.0.2:80\n','-'),
                           (f'{PRIVATE} Error: connect ECONNREFUSED 172.18.0.2:5432\n','-')):
            with self.subTest(result=result):
                self.assertEqual(d._log_hint('backend',log.encode()),result)
    def test_scoped_events_order_only_no_absolute_time_id_or_log(self):
        timeline=(f'1710000000000000000 start {PROJECT} backend -\n'
                  f'1710000001000000000 die {PROJECT} backend 1\n'
                  f'1710000002000000000 start {PROJECT} backend -\n'
                  f'1710000002500000000 oom {PROJECT} backend -\n'
                  f'1710000003000000000 health_status: starting {PROJECT} backend -\n'
                  f'1710000003000000000 start foreign-project backend -\n').encode()
        pg=b'2024-03-09T16:00:01.500000000Z PostgreSQL init process complete; ready for start up.\n'
        r=d._startup_trace(PROJECT,timeline,pg)
        self.assertEqual(r,(2,1,'B',True))
        self.assertIsNone(d._startup_trace(PROJECT,timeline+b' ' * 65536,pg))
        self.assertEqual(d._startup_trace(PROJECT,timeline,b'raw '+PRIVATE.encode())[:3],(2,1,'-'))
    def test_protocol_rejects_nonfinite_markers_and_never_uses_process_text(self):
        err,_=self.make_refusal((f'container {PROJECT}-backend-1 exited (1)\n'+BASE+'\n').encode())
        snapshot={'db':['R','H',0,'-','P'],'preview-worker':['R','H',0,'-','-'],
                  'backend':['R','S',0,'-','T']}
        trace=[1,2,1,1,0,'B',False]
        e={'phase':'STOP',**d.event(err,snapshot,trace)}
        with self.assertRaisesRegex(ValueError,r'BACKEND_UP; C:E .* Q:1 K:2.1.1.0.B.-') as caught:
            o.accepted(e,'guest-install-a',[{'phase':'HOST_READY'}],None)
        self.assertRegex(str(caught.exception),r'^[A-Za-z0-9 _,.;:-]{1,120}$')
        self.assertNotIn(PRIVATE,json.dumps(e))
        for bad in ([1,2,1,1,0,'B',PRIVATE],[1,2,1,1,0,'B',1],[1,True,1,1,0,'B',False],
                    [1,2,256,1,0,'B',False], [1,2,1,1,0,'C',False], {'raw':PRIVATE}):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError,'^malformed refusal$'):
                o.accepted(dict(e,startup=bad),'guest-install-a',[{'phase':'HOST_READY'}],None)


if __name__=='__main__':
    unittest.main(verbosity=2)
