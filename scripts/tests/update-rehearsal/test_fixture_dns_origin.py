#!/usr/bin/env python3
"""DNS origin and IPv4 isolation contracts; does not touch the live hosts file."""
import importlib.util
from pathlib import Path
import socket
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent


def module(name, file):
    s = importlib.util.spec_from_file_location(name, file)
    obj = importlib.util.module_from_spec(s)
    s.loader.exec_module(obj)
    return obj


guest = module('fixture_guest_dns', HERE/'guest.py')
probe = module('fixture_probe_dns', HERE.parent/'signed-update-host-probe.py')
ID = 'abcdef123456'
PROJECT = 'hc-ui-update-'+ID
DOMAIN = PROJECT+'.example.test'
ORIGIN = 'https://'+DOMAIN+':8443'
A = 'a4'*20
PLAN = {'id':ID, 'host':PROJECT, 'mode':'install-a-only', 'disks': {'db':'aa','storage':'bb','upload':'cc'}}
BASE_HOSTS = b'127.0.0.1 localhost\n::1 localhost ip6-loopback'


def loopback(*args, **kwargs):  # getaddrinfo through the guest's normal resolver
    return [(socket.AF_INET,socket.SOCK_STREAM,6,'',('127.0.0.1',0))]


class FixtureDnsOrigin(unittest.TestCase):
    def test_exact_stock_answers_use_dns_but_keep_the_original_bind(self):
        ans = guest.answers(PLAN, {'backend':'pinned-be','frontend':'pinned-fe'})
        self.assertEqual(ans['public_host'], DOMAIN)
        self.assertEqual(guest.fixture_origin(PLAN), ORIGIN)
        self.assertEqual(ans['public_bind_ip'], '127.0.0.1')
        self.assertEqual((ans['http_port'],ans['https_port']), (8080,8443))
        self.assertEqual(ans['project_name'], PROJECT)
        with self.assertRaises(ValueError):
            guest.fixture_origin(dict(PLAN,host='another.example.test'))
        with self.assertRaises(ValueError):
            guest.fixture_origin(dict(PLAN,id=['abcdef123456']))

    def test_hosts_file_adds_exactly_one_ipv4_mapping_or_refuses(self):
        result = guest.fixture_hosts_append(BASE_HOSTS, DOMAIN)
        self.assertEqual(result,b'\n127.0.0.1 '+DOMAIN.encode()+b'\n')
        for bad in (b'::1 '+DOMAIN.encode(), b'198.18.0.1 '+DOMAIN.upper().encode()+b'.',
                    b'127.0.0.1 other '+DOMAIN.encode()+b' # alias'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                guest.fixture_hosts_append(BASE_HOSTS+b'\n'+bad+b'\n',DOMAIN)
        self.assertIn(DOMAIN.encode(),guest.fixture_hosts_append(b'# '+DOMAIN.encode()+b'\n',DOMAIN))
        with self.assertRaises(ValueError):
            guest.fixture_hosts_append(BASE_HOSTS,'other.example.test')
        with self.assertRaises(ValueError):
            guest.fixture_hosts_append(b'x'*65537,DOMAIN)

    def test_host_only_does_not_change_hosts_or_negotiate_dns(self):
        with patch.object(guest.os,'open') as op, patch.object(guest.socket,'getaddrinfo') as lookup:
            guest.configure_fixture_origin(dict(PLAN,mode='host-only'))
        op.assert_not_called()
        lookup.assert_not_called()

    def test_worker_probe_origin_has_exact_host_port_and_channel(self):
        cfg={'public_host':DOMAIN,'https_port':8443,'channel':'test'}
        with patch.object(probe.socket,'getaddrinfo',side_effect=loopback) as lookup:
            probe.check_fixture_endpoint(ID,ORIGIN,cfg)
            lookup.assert_called_once_with(DOMAIN,None,family=socket.AF_UNSPEC,type=socket.SOCK_STREAM)
        for actual,config in ((ORIGIN+'/',cfg),(ORIGIN+'?a=1',cfg),(ORIGIN.replace('8443','18443'),cfg),
            ('https://127.0.0.1:8443',cfg),(ORIGIN.replace(DOMAIN,DOMAIN+'.attacker.test'),cfg),
            (ORIGIN,dict(cfg,public_host='wrong.example.test')),(ORIGIN,dict(cfg,https_port=True)),
            (ORIGIN,dict(cfg,channel='release'))):
            with self.subTest(actual=actual), patch.object(probe.socket,'getaddrinfo') as lookup, self.assertRaises(ValueError):
                probe.check_fixture_endpoint(ID,actual,config)
            lookup.assert_not_called()
        for result in ([],loopback()+[(socket.AF_INET6,1,6,'',('::1',0,0,0))],
                        [(socket.AF_INET,1,6,'',('198.18.0.1',0))]):
            with self.subTest(result=result), patch.object(probe.socket,'getaddrinfo',return_value=result), self.assertRaises(ValueError):
                probe.check_fixture_endpoint(ID,ORIGIN,cfg)
        with patch.object(probe.socket,'getaddrinfo') as lookup:
            probe.check_fixture_endpoint(ID,'https://127.0.0.1:18443',{'public_host':'127.0.0.1','https_port':18443})
            lookup.assert_not_called()


if __name__ == '__main__': unittest.main(verbosity=2)
