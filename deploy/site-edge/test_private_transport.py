"""Real pinned nginx outer/private inner transport; disposable fixture only."""
import http.client
import json
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import tempfile
import time
import unittest
from maintenance_contract import render_private_transport, PRIVATE_INGRESS_SOCKET
from test_nginx_contract import UnixHTTPConnection

ROOT = Path(__file__).parent
NGINX = shutil.which('nginx')
OPENSSL = shutil.which('openssl')


def loopback_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as server:
        server.bind(('127.0.0.1', 0))
        return server.getsockname()[1]


@unittest.skipUnless(NGINX and OPENSSL, 'requires pinned nginx and openssl on disposable Linux')
class RealPrivateTransportTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='hc-private-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.private_socket = self.root/'inner.sock'
        self.frontend_socket = self.root/'frontend.sock'
        self.ready = self.root/'READY'
        self.manual=self.root/'OPEN';self.manual.touch()
        self.outer_tls = loopback_port()
        self.outer_http = loopback_port()
        self.inner_tls = loopback_port()
        self.inner_http = loopback_port()
        self.certificate = self.root/'cert.pem'
        self.key = self.root/'key.pem'
        subprocess.run([OPENSSL,'req','-x509','-newkey','rsa:2048','-nodes','-days','1',
                        '-subj','/CN=hc.test','-keyout',str(self.key),'-out',str(self.certificate)],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        assets = self.root/'assets'; assets.mkdir()
        for name in ('maintenance.html', 'maintenance.json','maintenance-admin.html'):
            shutil.copyfile(ROOT/name, assets/name)
        template = (ROOT.parent/'ingress'/'default.conf.template').read_text(encoding='utf-8')
        maps, outer, inner = render_private_transport(template,(ROOT/'maintenance-admin.html').read_bytes())
        # Only relocate fixture socket paths, certificate paths, listener ports
        # and actual frontend DNS name. Preserve the generated trust/proxy rules.
        def common(conf):
            return (conf.replace('${PUBLIC_HOST}', 'hc.test')
                    .replace('/etc/nginx/tls/current/fullchain.pem', str(self.certificate))
                    .replace('/etc/nginx/tls/current/privkey.pem', str(self.key))
                    .replace(PRIVATE_INGRESS_SOCKET, str(self.private_socket)))
        inner = (common(inner)
                 .replace('127.0.0.1:80 default_server;', f'127.0.0.1:{self.inner_http} default_server;')
                 .replace('127.0.0.1:443 ssl', f'127.0.0.1:{self.inner_tls} ssl')
                 .replace('http://frontend:80;', f'http://unix:{self.frontend_socket}:;'))
        outer = (common(outer)
                 .replace('listen 80 default_server;', f'listen 127.0.0.1:{self.outer_http} default_server;')
                 .replace('listen 443 ssl', f'listen 127.0.0.1:{self.outer_tls} ssl')
                 .replace('/run/homecloud-site-edge/READY', str(self.ready))
                 .replace('/run/homecloud-site-manual/OPEN', str(self.manual))
                 .replace('/usr/share/homecloud-site-edge/', str(assets)+'/'))
        upgrade = (ROOT.parent/'ingress'/'upgrade.conf').read_text(encoding='utf-8')
        frontend = f'''server {{
            listen unix:{self.frontend_socket};
            location / {{
                default_type text/plain;
                return 200 "$http_x_forwarded_for|$http_x_real_ip|$http_x_forwarded_proto|$http_x_forwarded_host|$http_host|$http_range";
            }}
        }}'''
        self.inner = self.start('inner', upgrade + inner + frontend)
        self.outer = self.start('outer', upgrade + maps + outer)
        self.wait_https(self.outer_tls, self.outer)
        self.wait_https(self.inner_tls, self.inner)

    def start(self, role, content):
        directory = self.root/role; directory.mkdir()
        for name in ('client', 'proxy', 'fastcgi', 'uwsgi', 'scgi'):
            (directory/name).mkdir()
        config = directory/'nginx.conf'
        config.write_text(f'''pid {directory}/nginx.pid;
error_log stderr notice;
master_process off;
events {{ worker_connections 64; }}
http {{
    client_body_temp_path {directory}/client;
    proxy_temp_path {directory}/proxy;
    fastcgi_temp_path {directory}/fastcgi;
    uwsgi_temp_path {directory}/uwsgi;
    scgi_temp_path {directory}/scgi;
    {content}
}}
''')
        argv = [NGINX,'-c',str(config),'-p',str(directory)+'/']
        check = subprocess.run([*argv,'-t'], capture_output=True, timeout=10)
        self.assertEqual(check.returncode, 0, check.stderr.decode(errors='replace'))
        proc = subprocess.Popen([*argv,'-g','daemon off;'], stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        self.addCleanup(self.stop, proc)
        return proc

    @staticmethod
    def stop(proc):
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill(); proc.wait(timeout=5)
        if not proc.stderr.closed:
            proc.stderr.close()

    def https(self, port, uri, method='GET', host='hc.test', **headers):
        conn = http.client.HTTPSConnection('127.0.0.1', port, timeout=3,
                                           context=ssl._create_unverified_context(),
                                           source_address=('127.0.0.2',0))
        try:
            conn.request(method, uri, headers={'Host':host,**headers})
            response = conn.getresponse()
            return response.status, {k.lower():v for k,v in response.getheaders()}, response.read()
        finally:
            conn.close()

    def wait_https(self, port, proc):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                self.fail(proc.stderr.read().decode(errors='replace'))
            try:
                self.https(port,'/')
                return
            except OSError:
                time.sleep(.025)
        self.fail('disposable HTTPS listener did not start')

    def test_outer_terminates_tls_preserves_client_identity_range_and_survives_private_stop(self):
        self.assertEqual(self.https(self.outer_tls,'/',Accept='text/html')[0],503)
        self.assertEqual(self.https(self.outer_tls,'/',host='untrusted.test')[0],421)
        # Loopback-only legacy healthcheck still works while the public gate is closed.
        self.assertEqual(self.https(self.inner_tls,'/')[0],200)
        with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as probe:
            probe.settimeout(.5)
            with self.assertRaises(OSError):
                probe.connect(('127.0.0.2',self.inner_tls))
        direct = UnixHTTPConnection(self.private_socket)
        try:
            direct.request('GET','/',headers={'Host':'untrusted.test'})
            response=direct.getresponse(); self.assertEqual(response.status,421); response.read()
        finally:
            direct.close()
        self.ready.touch()
        status, _, body = self.https(self.outer_tls,'/api/v1/files/1/download',
            Range='bytes=8-32', **{'X-Forwarded-For':'198.51.100.10',
                                  'X-Forwarded-Proto':'http','X-Forwarded-Host':'untrusted.test',
                                  'X-Real-IP':'203.0.113.8'})
        self.assertEqual(status,200)
        self.assertEqual(body.decode(),'127.0.0.2|127.0.0.2|https|hc.test|hc.test|bytes=8-32')
        self.ready.unlink()
        self.stop(self.inner)
        # Real separate nginx processes: public outer TLS continues to produce
        # the same static response when private ingress and frontend have stopped.
        first = self.https(self.outer_tls,'/share/known-token',Accept='text/html')
        second = self.https(self.outer_tls,'/library-share/nonexistent',Accept='text/html')
        self.assertEqual(first[0],503);self.assertEqual(second[0],503)
        self.assertEqual(first[2],second[2]);self.assertEqual(first[1]['retry-after'],'60')
        self.assertEqual(first[1]['cache-control'],'no-store')
        status, _, body = self.https(self.outer_tls,'/api/v1/files/1/download',
                                      Accept='text/html',Range='bytes=8-32')
        self.assertEqual(status,503);self.assertEqual(json.loads(body)['code'],'SITE_MAINTENANCE')

    def test_manual_closed_allows_only_admin_recovery_when_host_ready(self):
        self.ready.touch();self.manual.unlink()
        for path in ('/share/known','/library-share/unknown','/api/v1/files/1/download'):
            self.assertEqual(self.https(self.outer_tls,path,Accept='text/html')[0],503)
        status,headers,body=self.https(self.outer_tls,'/maintenance-admin',Accept='text/html')
        self.assertEqual(status,200);self.assertEqual(body,(ROOT/'maintenance-admin.html').read_bytes())
        self.assertIn('sha256-',headers['content-security-policy']);self.assertEqual(headers['cache-control'],'no-store')
        for method,path in (('POST','/api/v1/auth/login'),('POST','/api/v1/auth/logout'),('GET','/api/v1/admin/site-maintenance'),('PUT','/api/v1/admin/site-maintenance')):
            self.assertEqual(self.https(self.outer_tls,path,method=method)[0],200)
        for method,path in (('GET','/api/v1/auth/login'),('POST','/api/v1/auth/refresh'),('POST','/api/v1/admin/site-maintenance'),('GET','/api/v1/admin/site-maintenance/'),('GET','/api/v1/admin/SITE-MAINTENANCE')):
            self.assertEqual(self.https(self.outer_tls,path,method=method)[0],503)
        self.ready.unlink()
        for method,path in (('GET','/maintenance-admin'),('POST','/api/v1/auth/login'),('PUT','/api/v1/admin/site-maintenance')):
            self.assertEqual(self.https(self.outer_tls,path,method=method,Accept='text/html')[0],503)
        self.ready.touch();self.manual.touch()
        self.assertEqual(self.https(self.outer_tls,'/maintenance-admin')[0],404)
        self.assertEqual(self.https(self.outer_tls,'/share/previously-shared')[0],200)


if __name__ == '__main__':
    unittest.main()
