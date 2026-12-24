"""Disposable real-nginx integration harness; does not launch a live service.

Uses only private Unix sockets & temporary files, never system ports/config.
Run on the pinned signed nginx image/Linux after copying these capsule files.
"""
import http.client
import json
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from maintenance_contract import render_nginx_contract

ROOT = Path(__file__).parent
NGINX = shutil.which('nginx')


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__('homecloud.test', 80, timeout=3)
        self.path = str(path)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


@unittest.skipUnless(NGINX, 'requires nginx (run on disposable Linux/pinned image)')
class RealNginxContractTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='hc-edge-')
        self.addCleanup(tmp.cleanup)
        # Short absolute path required for AF_UNIX across platforms.
        self.root = Path(tmp.name).resolve()
        self.sock = self.root / 'edge.sock'
        self.upstream = self.root / 'upstream.sock'
        self.ready = self.root / 'READY'
        self.manual=self.root/'OPEN';self.manual.touch()
        assets = self.root / 'assets'
        assets.mkdir()
        for name in ('maintenance.html', 'maintenance.json'):
            shutil.copyfile(ROOT / name, assets / name)
        for name in ('client', 'proxy', 'fastcgi', 'uwsgi', 'scgi'):
            (self.root / name).mkdir()
        maps, gate, locations = render_nginx_contract()
        # Relocate the two controlled production paths only, no route/header
        # behavioral changes in this harness.
        gate = gate.replace('/run/homecloud-site-edge/READY', str(self.ready)).replace('/run/homecloud-site-manual/OPEN',str(self.manual))
        locations = locations.replace('/usr/share/homecloud-site-edge/', str(assets) + '/')
        config = self.root / 'nginx.conf'
        config.write_text(f'''pid {self.root}/nginx.pid;
error_log stderr notice;
master_process off;
events {{ worker_connections 64; }}
http {{
    access_log off;
    client_body_temp_path {self.root}/client;
    proxy_temp_path {self.root}/proxy;
    fastcgi_temp_path {self.root}/fastcgi;
    uwsgi_temp_path {self.root}/uwsgi;
    scgi_temp_path {self.root}/scgi;
    {maps}
    server {{
        listen unix:{self.upstream};
        location / {{ return 200 "ordinary application"; }}
        location = /api/ssd-busy {{
            default_type application/json;
            return 503 '{{"code":"SSD_FINALIZATION_BUSY"}}';
        }}
    }}
    server {{
        listen unix:{self.sock};
        location / {{
            {gate}
            proxy_pass http://unix:{self.upstream}:;
        }}
        {locations}
    }}
}}
''')
        argv = [NGINX, '-c', str(config), '-p', str(self.root) + '/']
        check = subprocess.run([*argv, '-t'], capture_output=True, timeout=10)
        self.assertEqual(check.returncode, 0, check.stderr.decode(errors='replace'))
        proc = subprocess.Popen([*argv, '-g', 'daemon off;'], stdout=subprocess.DEVNULL,
                                stderr=subprocess.PIPE)
        self.addCleanup(self.stop_proc, proc)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                self.fail(proc.stderr.read().decode(errors='replace'))
            if self.sock.is_socket():
                break
            time.sleep(.025)
        else:
            self.fail('disposable nginx did not start')

    @staticmethod
    def stop_proc(proc):
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        proc.stderr.close()

    def request(self, method, uri, **headers):
        conn = UnixHTTPConnection(self.sock)
        try:
            conn.request(method, uri, headers=headers)
            response = conn.getresponse()
            return response.status, {k.lower(): v for k, v in response.getheaders()}, response.read()
        finally:
            conn.close()

    def assert_closed(self, result, mime):
        status, headers, body = result
        self.assertEqual(status, 503)
        self.assertTrue(headers.get('content-type', '').startswith(mime), headers)
        self.assertEqual(headers.get('retry-after'), '60')
        self.assertEqual(headers.get('cache-control'), 'no-store')
        self.assertEqual(headers.get('referrer-policy'), 'no-referrer')
        self.assertNotIn('location', headers)
        return body

    def test_closed_assets_identical_no_metadata_head_range_and_api(self):
        original = self.assert_closed(self.request('GET', '/', Accept='text/html'), 'text/html')
        for url in ('/share/existing', '/share/absent?secret=do-not-reflect', '/library-share/unknown'):
            self.assertEqual(self.assert_closed(self.request('GET', url, Accept='text/html'), 'text/html'), original)
        self.assertEqual(self.assert_closed(self.request('HEAD', '/share/existing', Accept='text/html'), 'text/html'), b'')
        for method, url, headers in (
            ('GET', '/api/v1/sharing/public/test/download', {'Accept':'text/html'}),
            ('GET', '/share/existing', {'Accept':'text/html', 'Range':'bytes=10-20'}),
            ('POST', '/files', {'Accept':'text/html'}),
        ):
            body = self.assert_closed(self.request(method, url, **headers), 'application/json')
            self.assertEqual(json.loads(body)['code'], 'SITE_MAINTENANCE')

    def test_gate_reads_positive_marker_live_and_does_not_rewrite_application_503(self):
        self.ready.touch()
        self.assertEqual(self.request('GET', '/')[0], 200)
        status, headers, body = self.request('GET', '/api/ssd-busy', Accept='text/html')
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(body), {'code': 'SSD_FINALIZATION_BUSY'})
        self.assertNotIn('retry-after', headers)
        self.ready.unlink()
        self.assert_closed(self.request('GET', '/', Accept='text/html'), 'text/html')


if __name__ == '__main__':
    unittest.main()
