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
    def test_nfs_append_exact_body_and_small_finalization_routes(self):
        library='4966eb10-a713-4f2c-9e48-c8bcc8bad7e2'
        operation='26605e17-15b7-4257-9e42-165dbd4a9fb3'
        base=f"/api/v1/external-libraries/{library}/folders/{FOLDER}/nfs-append"
        for config in TEMPLATES:
            with self.subTest(config=config.name):
                routes=re.findall(r'location ~ "([^"]+)"\s*\{([^}]+)\}', config.read_text())
                matched=matching(routes,base+f"/{operation}/body")
                self.assertEqual(len(matched),1)
                for directive in ('client_max_body_size 1024m;', 'proxy_request_buffering off;', 'proxy_buffering off;', 'proxy_read_timeout 320s;', 'proxy_next_upstream off;'):
                    self.assertIn(directive,matched[0])
                for action in ('advance','cancel'):
                    matches=matching(routes,base+f"/{operation}/{action}")
                    self.assertEqual(len(matches),1)
                    self.assertIn('client_max_body_size 16k;',matches[0])
                    self.assertIn('proxy_read_timeout 320s;',matches[0])
                    self.assertIn('proxy_next_upstream off;',matches[0])
                for path in (base,base+f"/{operation}",base+f"/{operation}/body/extra",base+"/bad/body",base+"/"+"a"*36+"/body",f"/api/v1/external-library-guest/{FOLDER}/{operation}/body"):
                    self.assertFalse(any('1024m' in body or '320s' in body for body in matching(routes,path)))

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
