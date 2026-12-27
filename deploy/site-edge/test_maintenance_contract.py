"""Local edge capsule tests; nginx/Linux and signed transitions are separate."""
import importlib
import json
from pathlib import Path
import unittest

ROOT = Path(__file__).parent
GOOD_MANIFEST = 'a' * 64
GOOD_EDGE_INSTANCE = 'b' * 64
GOOD_START = 'c' * 32


class MaintenanceContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert (ROOT / 'maintenance_contract.py').exists(), 'edge contract not implemented'
        cls.contract = importlib.import_module('maintenance_contract')

    def test_browser_documents_at_same_share_path(self):
        for path in ('/', '/login', '/files', '/files/folders/123', '/files/trash',
                     '/files/favorites', '/files/search', '/files/libraries/abc',
                     '/files/preview/holidays', '/share/valid-token',
                     '/share/nonexistent-token', '/library-share/another'):
            with self.subTest(path=path):
                self.assertEqual(self.contract.closed_body('GET', path, 'text/html,application/xhtml+xml'),
                                 'maintenance.html')
                self.assertEqual(self.contract.closed_body('HEAD', path, 'TEXT/HTML'),
                                 'maintenance.html')

    def test_html_accept_never_changes_machine_api_download_range_or_write(self):
        for method, path, byte_range in (
            ('GET', '/api/v1/files/1/download', ''),
            ('GET', '/api/v1/external-library-downloads/token', ''),
            ('GET', '/api/v1/sharing/public/token/download', ''),
            ('GET', '/API/v1/file', ''),
            ('GET', '/share/token/download', ''),
            ('GET', '/share/token', 'bytes=100-'),
            ('PUT', '/files', ''), ('POST', '/share/token', ''),
            ('OPTIONS', '/library-share/token', ''),
        ):
            with self.subTest(method=method, path=path, byte_range=byte_range):
                self.assertEqual(self.contract.closed_body(method, path, 'text/html', byte_range),
                                 'maintenance.json')
        self.assertEqual(self.contract.closed_body('GET', '/share/token', 'application/json'),
                         'maintenance.json')
        self.assertEqual(self.contract.closed_body('GET', '/share/token', 'text/html;q=0, application/json'),
                         'maintenance.json')
        self.assertEqual(self.contract.closed_body('GET', '/share/token', 'application/json, text/html; q=0.000'),
                         'maintenance.json')
        self.assertEqual(self.contract.closed_body('GET', '/share/token', 'text/html;q=0.8'),
                         'maintenance.html')

    def test_static_page_has_no_external_resources_metadata_or_scripts(self):
        page = (ROOT / 'maintenance.html').read_text(encoding='utf-8')
        self.assertIn('HomeCloud', page)
        self.assertIn('M16.25 10a4.5 4.5 0 0 1 0 9H9a7 7 0 1 1 6.71-9z', page)
        self.assertIn('Сервис на обслуживании', page)
        for banned in ('<script', 'http://', 'https://', 'src=', '<iframe', '<form', '$request_uri', '<!--'):
            self.assertNotIn(banned, page.lower())
        self.assertEqual(json.loads((ROOT / 'maintenance.json').read_text()),
                         {'code': 'SITE_MAINTENANCE', 'message': 'Service temporarily unavailable'})

    def test_nginx_gate_contract_uses_only_positive_marker_and_dedicated_static_503(self):
        maps, gate, locations = self.contract.render_nginx_contract()
        self.assertIn('map $uri $hc_maintenance_document_route', maps)
        self.assertIn('map $http_range $hc_maintenance_no_range', maps)
        self.assertIn('maintenance.json', maps)
        self.assertIn('maintenance.html', maps)
        self.assertIn('if (!-f /run/homecloud-site-edge/READY) { return 503; }', gate)
        self.assertIn('proxy_intercept_errors off;', gate)
        self.assertIn('open_file_cache off;', gate)
        self.assertIn('error_page 503 =503 /__hc_site_edge__/$hc_maintenance_asset;', gate)
        self.assertEqual(locations.count('internal;'), 2)
        self.assertEqual(locations.count('Retry-After 60 always;'), 2)
        self.assertEqual(locations.count('Cache-Control "no-store" always;'), 2)
        self.assertEqual(locations.count('Referrer-Policy "no-referrer" always;'), 2)
        self.assertNotIn('proxy_pass', locations)
        self.assertNotIn('$request_uri', locations)

    def test_signed_legacy_template_derives_outer_and_loopback_unix_inner_without_other_ports(self):
        legacy = (ROOT.parent / 'ingress' / 'default.conf.template').read_text(encoding='utf-8')
        maps, outer, inner = self.contract.render_private_transport(legacy,(ROOT/'maintenance-admin.html').read_bytes())
        self.assertIn('map $uri $hc_maintenance_document_route', maps)
        self.assertEqual(outer.count('proxy_pass http://unix:/run/homecloud-site-private/ingress.sock:;'), 4)
        self.assertEqual(outer.count('if (!-f /run/homecloud-site-edge/READY) { return 503; }'), 5)
        for line in ('listen 80 default_server;', 'listen 443 ssl default_server;', 'listen 443 ssl;',
                     'client_max_body_size 1024m;', 'proxy_read_timeout 3600s;',
                     'proxy_set_header Range $http_range;'):
            self.assertIn(line, outer)
        self.assertNotIn('proxy_pass http://frontend:80;', outer)
        self.assertIn('listen 127.0.0.1:80 default_server;', inner)
        self.assertIn('listen 127.0.0.1:443 ssl default_server;', inner)
        self.assertIn('listen 127.0.0.1:443 ssl;', inner)
        self.assertIn('listen unix:/run/homecloud-site-private/ingress.sock default_server;', inner)
        self.assertIn('listen unix:/run/homecloud-site-private/ingress.sock;', inner)
        self.assertIn('set_real_ip_from unix:;', inner)
        self.assertIn('real_ip_header X-Forwarded-For;', inner)
        self.assertNotIn('listen 443 ssl;', inner)
        self.assertNotIn('listen 80 default_server;', inner)
        self.assertNotIn('READY', inner)
        self.assertEqual(inner.count('proxy_pass http://frontend:80;'), 4)
        import re
        version_route = re.search(r'(?m)^  location ~ "\^/api/v1/\(\?:uploads/version-session\|file-versions/.*?^  }\n', legacy, re.S).group(0)
        old = legacy.replace(version_route, '')
        _, old_outer, old_inner = self.contract.render_private_transport(old, (ROOT/'maintenance-admin.html').read_bytes())
        self.assertEqual(old_outer.count('proxy_pass http://unix:/run/homecloud-site-private/ingress.sock:;'), 3)
        self.assertEqual(old_inner.count('proxy_pass http://frontend:80;'), 3)
        for malformed in (legacy.replace(version_route, version_route * 2),
                          legacy.replace('proxy_read_timeout 930s;', 'proxy_read_timeout 940s;'),
                          legacy.replace('uploads/version-session|', 'uploads/other|')):
            with self.assertRaises(ValueError):
                self.contract.render_private_transport(malformed, (ROOT/'maintenance-admin.html').read_bytes())
        self.assertIn('proxy_read_timeout 930s;', outer)
        self.assertIn('proxy_read_timeout 930s;', inner)
        for changed in (legacy.replace('proxy_pass http://frontend:80;', 'proxy_pass http://unexpected:80;', 1),
                        legacy.replace('listen 80 default_server;', 'listen 81 default_server;'),
                        legacy.replace('listen 443 ssl;', 'listen 443 ssl; listen 444 ssl;')):
            with self.assertRaises(ValueError):
                self.contract.render_private_transport(changed,(ROOT/'maintenance-admin.html').read_bytes())

    def test_manual_gate_independent_and_recovery_csp_uses_exact_signed_script(self):
        import base64, hashlib, re
        page=(ROOT/'maintenance-admin.html').read_bytes()
        maps,gate,locations=self.contract.render_nginx_contract()
        self.assertIn('if (!-f /run/homecloud-site-manual/OPEN)',gate)
        self.assertIn('~^POST:/api/v1/auth/(login|logout)$',maps)
        self.assertIn('~^(GET|PUT):/api/v1/admin/site-maintenance$',maps)
        self.assertNotIn('/api/v1/files',maps)
        recovery=self.contract.render_manual_recovery_location(page)
        script=re.search(br'<script>(.*?)</script>',page,re.S).group(1)
        expected='sha256-'+base64.b64encode(hashlib.sha256(script).digest()).decode()
        self.assertIn(expected,recovery);self.assertIn("connect-src 'self'",recovery)
        self.assertIn('if (!-f /run/homecloud-site-edge/READY) { return 503; }',recovery)
        self.assertIn('location = /maintenance-admin',recovery)
        self.assertIn('if (-f /run/homecloud-site-manual/OPEN) { return 404; }',recovery)
        with self.assertRaises(ValueError):self.contract.render_manual_recovery_location(page+b'<script>bad</script>')

    def test_per_start_gate_scripts_require_ephemeral_root_owned_state_and_nonce(self):
        startup, control = self.contract.render_edge_boot_scripts()
        main = self.contract.render_edge_main_config()
        self.assertIn('pid /run/homecloud-site-edge/nginx.pid;', main)
        self.assertNotIn('/var/run/', main)
        for script in (startup, control):
            self.assertIn('stat -f -c %T "$state"',script)
            self.assertIn('0:0:755',script)
            self.assertIn('test "$(id -u)" = 0',script)
        self.assertIn('rm -f -- "$state/READY" "$state/START"',startup)
        self.assertIn('/dev/urandom',startup)
        self.assertIn('exec /usr/sbin/nginx -g',startup)
        self.assertIn('test "$(cat "$state/START")" = "$expected"',control)
        self.assertIn('chmod 644 "$temporary"',control)
        self.assertIn('mv -f -- "$temporary" "$state/READY"',control)

    def proof(self, **kw):
        values = dict(manifest=GOOD_MANIFEST, edge_instance=GOOD_EDGE_INSTANCE,
                      start=GOOD_START, private_smoke_ok=True)
        values.update(kw)
        return self.contract.ReadinessProof(**values)

    def gate(self, **kw):
        expected = dict(host_closed=False, manual_closed=False, activation_complete=True,
                        manifest=GOOD_MANIFEST, edge_instance=GOOD_EDGE_INSTANCE,
                        current_start=GOOD_START, proof=self.proof())
        expected.update(kw)
        return self.contract.open_permitted(**expected)

    def test_gate_requires_exact_generation_edge_instance_and_start(self):
        self.assertTrue(self.gate())
        for proof in (None, self.proof(manifest='d'*64), self.proof(edge_instance='e'*64),
                      self.proof(start='f'*32), self.proof(private_smoke_ok=False),
                      self.proof(private_smoke_ok='true')):
            self.assertFalse(self.gate(proof=proof))
        self.assertFalse(self.gate(manifest='garbage', proof=self.proof(manifest='garbage')))
        self.assertFalse(self.gate(current_start='unknown', proof=self.proof(start='unknown')))

    def test_absence_ambiguity_manual_and_host_are_independent_closed_causes(self):
        self.assertFalse(self.gate(host_closed=True, manual_closed=False))
        self.assertFalse(self.gate(host_closed=False, manual_closed=True))
        self.assertFalse(self.gate(host_closed=True, manual_closed=True))
        self.assertFalse(self.gate(host_closed=None))
        self.assertFalse(self.gate(manual_closed=None))
        self.assertFalse(self.gate(host_closed=0))
        self.assertFalse(self.gate(activation_complete=False))
        self.assertFalse(self.gate(activation_complete=None))


if __name__ == '__main__':
    unittest.main()
