"""Opt-in disposable Docker boot/READY fixture; never publishes host ports."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
import unittest
import uuid
from maintenance_contract import render_edge_boot_scripts, render_nginx_contract

ROOT = Path(__file__).parent
IMAGE = 'ghcr.io/sv3t0v1k/homecloud-sec03-ingress@sha256:a293144287ad2034ed93a5e0b81f68ff2c6aae913a72dffd5516164db63909c2'


@unittest.skipUnless(os.environ.get('HOMECLOUD_SITE_EDGE_DOCKER_FIXTURE') == '1' and shutil.which('docker'),
                     'explicit disposable Docker fixture required')
class BootReadyTest(unittest.TestCase):
    def docker(self,*args,**kw):
        return subprocess.run(['docker',*args],capture_output=True,timeout=30,**kw)

    def setUp(self):
        tmp=tempfile.TemporaryDirectory(prefix='hc-edge-boot-');self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve();assets=self.root/'assets';assets.mkdir(mode=0o755)
        for name in ('maintenance.html','maintenance.json'):
            shutil.copyfile(ROOT/name,assets/name)
        manual=self.root/'manual';manual.mkdir();(manual/'OPEN').touch()
        startup,control=render_edge_boot_scripts()
        (self.root/'startup.sh').write_text(startup)
        (self.root/'control.sh').write_text(control)
        maps,gate,locations=render_nginx_contract()
        (self.root/'fixture.conf').write_text(f'''{maps}
server {{
    listen 127.0.0.1:8080;
    location / {{
        {gate}
        return 200 "fixture ready";
    }}
    {locations}
}}
''')
        name='hc-edge-boot-fixture-'+uuid.uuid4().hex[:12]
        result=self.docker('run','-d','--platform','linux/amd64','--network','none','--name',name,
                           '--label','io.homecloud.test-fixture=site-edge-boot',
                           '--tmpfs','/run/homecloud-site-edge:rw,nosuid,nodev,noexec,size=1048576,mode=0755',
                           '--mount',f'type=bind,src={self.root}/startup.sh,dst=/edge-startup.sh,readonly',
                           '--mount',f'type=bind,src={self.root}/control.sh,dst=/edge-control.sh,readonly',
                           '--mount',f'type=bind,src={self.root}/fixture.conf,dst=/etc/nginx/conf.d/default.conf,readonly',
                           '--mount',f'type=bind,src={assets},dst=/usr/share/homecloud-site-edge,readonly',
                           '--mount',f'type=bind,src={manual},dst=/run/homecloud-site-manual,readonly',
                           '--entrypoint','/bin/sh',IMAGE,'/edge-startup.sh')
        self.assertEqual(result.returncode,0,result.stderr.decode())
        self.cid=result.stdout.decode().strip();self.assertRegex(self.cid,r'^[0-9a-f]{64}$')
        self.addCleanup(self.docker,'rm','-f','-v',self.cid)
        data=json.loads(self.docker('container','inspect',self.cid,check=True).stdout)[0]
        self.assertEqual(data['Config']['Image'],IMAGE)
        self.assertEqual(data['Config']['Labels']['io.homecloud.test-fixture'],'site-edge-boot')
        self.assertEqual(data['HostConfig']['NetworkMode'],'none')
        self.assertFalse(data['HostConfig']['PortBindings'])
        self.assertIn('/run/homecloud-site-edge',data['HostConfig']['Tmpfs'])

    def exec(self,*args):
        return self.docker('exec',self.cid,*args)

    def wait_503(self):
        deadline=time.monotonic()+15
        while time.monotonic()<deadline:
            response=self.exec('wget','-S','-O-','--timeout=2','http://127.0.0.1:8080/')
            if b'HTTP/1.1 503' in response.stderr:
                return
            if b'HTTP/1.1 200' in response.stderr:
                self.fail('unexpected open gate')
            time.sleep(.2)
        logs=self.docker('logs',self.cid)
        self.fail((logs.stdout+logs.stderr).decode(errors='replace')[-2000:])

    def nonce(self):
        value=self.exec('cat','/run/homecloud-site-edge/START')
        self.assertEqual(value.returncode,0,value.stderr.decode())
        nonce=value.stdout.decode().strip(); self.assertRegex(nonce,r'^[0-9a-f]{32}$')
        return nonce

    def control(self,operation,nonce,generation='a'*64):
        return self.exec('/bin/sh','/edge-control.sh',operation,nonce,*([generation] if operation=='open' else []))

    def assert_open(self):
        response=self.exec('wget','-S','-O-','--timeout=2','http://127.0.0.1:8080/')
        self.assertEqual(response.returncode,0,response.stderr.decode())
        self.assertIn(b'HTTP/1.1 200',response.stderr)
        self.assertEqual(response.stdout,b'fixture ready')

    def test_exact_nonce_fences_same_container_after_actual_restart(self):
        self.wait_503(); start=self.nonce()
        wrong='f'*32 if start!='f'*32 else 'e'*32
        self.assertNotEqual(self.control('open',wrong).returncode,0)
        self.wait_503()
        self.assertNotEqual(self.control('open',start,'bad').returncode,0)
        self.wait_503()
        self.assertEqual(self.control('open',start).returncode,0)
        self.assertEqual(self.exec('cat','/run/homecloud-site-edge/READY').stdout.decode().strip(),start+' '+'a'*64)
        self.assert_open()
        self.assertEqual(self.control('close',start).returncode,0)
        self.wait_503()
        self.assertEqual(self.control('open',start).returncode,0)
        self.assert_open()
        self.assertEqual(self.docker('restart','--time','5',self.cid).returncode,0)
        self.wait_503()
        restarted=self.nonce();self.assertNotEqual(restarted,start)
        self.assertNotEqual(self.control('open',start).returncode,0)
        self.wait_503()
        self.assertEqual(self.control('open',restarted).returncode,0)
        self.assert_open()
        self.assertEqual(self.control('close',restarted).returncode,0)
        self.wait_503()


if __name__ == '__main__':
    unittest.main()
