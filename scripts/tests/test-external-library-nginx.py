#!/usr/bin/env python3
"""Contract for the narrowly scoped streaming routes, without a running proxy."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
TEMPLATES = (ROOT / "frontend/nginx.conf.template", ROOT / "deploy/ingress/default.conf.template")
LIBRARY = "1" * 36
FOLDER = "a" * 64
TICKET = "c" * 32

def matching(patterns, path):
    return [body for pattern, body in patterns if re.fullmatch(pattern, path)]

class ExternalLibraryProxy(unittest.TestCase):
    def test_nfs_owner_transport_reuses_only_retained_signed_owner_route(self):
        library='4966eb10-a713-4f2c-9e48-c8bcc8bad7e2'
        operation='26605e17-15b7-4257-9e42-165dbd4a9fb3'
        folder=f"/api/v1/external-libraries/{library}/folders/{FOLDER}"
        for config in TEMPLATES:
            with self.subTest(config=config.name):
                text=config.read_text()
                routes=re.findall(r'location ~ "([^"]+)"\s*\{([^}]+)\}', text)
                match=matching(routes,folder+'/upload')
                self.assertEqual(len(match),1)
                for directive in ('client_max_body_size 1024m;', 'proxy_request_buffering off;', 'proxy_buffering off;', 'proxy_read_timeout 245s;'):
                    self.assertIn(directive,match[0])
                # No new large/long public route and no new private-edge
                # upstream: the fourth route is exclusively owner version proof.
                for action in ('body','advance','cancel'):
                    self.assertFalse(any('1024m' in b or '245s' in b for b in matching(routes,folder+f"/nfs-append/{operation}/{action}")))
                self.assertNotIn('/nfs-append/',text)
                if config==TEMPLATES[1]:
                    self.assertEqual(text.count('    proxy_pass http://frontend:80;'),4)
                    proof_routes = [(pattern, body) for pattern, body in routes if '930s' in body]
                    self.assertEqual(len(proof_routes), 1)
                    self.assertEqual(proof_routes[0][0], r'^/api/v1/(?:uploads/version-session|file-versions/[1-9][0-9]*/restore)$')
                    self.assertIn('client_max_body_size 64k;', proof_routes[0][1])

    def test_only_external_uploads_get_their_bounded_streaming_allowance(self):
        for config in TEMPLATES:
            with self.subTest(config=config.name):
                text = config.read_text()
                routes = re.findall(r'location ~ "([^"]+)"\s*\{([^}]+)\}', text)
                for path in (
                    f"/api/v1/external-libraries/{LIBRARY}/folders/{FOLDER}/upload",
                    f"/api/v1/external-library-guest/{FOLDER}/upload",
                ):
                    matches = matching(routes, path)
                    self.assertEqual(len(matches), 1)
                    self.assertIn("client_max_body_size 1024m;", matches[0])
                    self.assertIn("proxy_request_buffering off;", matches[0])
                for path in (
                    "/api/v1/external-library-guest/invalid/upload",
                    f"/api/v1/external-library-guest/{FOLDER}/upload/extra",
                    f"/api/v1/external-library-guest/{FOLDER}",
                ):
                    self.assertFalse(any("1024m" in body for body in matching(routes, path)))
                for path in (
                    f"/api/v1/external-library-downloads/{TICKET}",
                    f"/api/v1/external-library-guest/{FOLDER}/files/{FOLDER}",
                ):
                    matches = matching(routes, path)
                    self.assertEqual(len(matches), 1)
                    self.assertIn("proxy_buffering off;", matches[0])
                    self.assertIn("proxy_max_temp_file_size 0;", matches[0])

if __name__ == "__main__":
    unittest.main()
