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
