#!/usr/bin/env python3
"""Check private archive and viewer routes at both nginx layers."""

import pathlib
import re
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[2]
CONFIGS = (
    ROOT / "frontend/nginx.conf.template",
    ROOT / "deploy/ingress/default.conf.template",
)
ARCHIVE_ID = "a" * 32


class NativeArchiveNginxTest(unittest.TestCase):
    def test_streaming_location_at_each_proxy(self):
        for config in CONFIGS:
            with self.subTest(config=config.relative_to(ROOT)):
                source = config.read_text()
                locations = re.findall(r"location ~ (\S+) \{([^}]+)\}", source)
                matches = [(pattern.strip('"'), body) for pattern, body in locations
                           if re.fullmatch(pattern.strip('"'), f"/api/v1/native-download-archives/{ARCHIVE_ID}")]
                self.assertEqual(len(matches), 1)
                pattern, body = matches[0]
                self.assertIsNone(re.fullmatch(pattern, "/api/v1/native-download-archives/invalid"))
                self.assertIsNone(re.fullmatch(pattern, f"/api/v1/native-download-archives/{ARCHIVE_ID}/extra"))
                self.assertIn("proxy_buffering off;", body)
                self.assertIn("proxy_max_temp_file_size 0;", body)
                self.assertIn("proxy_http_version 1.1;", body)

    def test_viewer_content_streams_under_express_route_variants(self):
        session = "/api/v1/viewer/12/12345678-1234-4123-a123-123456789abc"
        for config in CONFIGS:
            source = config.read_text()
            locations = re.findall(r"location ~ (\S+) \{([^}]+)\}", source)
            routes = [session + suffix for suffix in ("/content", "/content/", "/Content")]
            routes.append(session.replace("/v1/viewer/", "/V1/Viewer/") + "/content")
            for route in routes:
                with self.subTest(config=config.relative_to(ROOT), route=route):
                    bodies = [body for pattern, body in locations
                              if re.fullmatch(pattern.strip('"'), route)]
                    self.assertEqual(len(bodies), 1)
                    self.assertIn("proxy_buffering off;", bodies[0])
                    self.assertIn("proxy_max_temp_file_size 0;", bodies[0])
                    self.assertIn("proxy_set_header Range $http_range;", bodies[0])
            self.assertFalse(any(re.fullmatch(pattern.strip('"'), session + "/renew")
                                 for pattern, _ in locations))

    def test_scoped_private_share_only_content_is_streamed(self):
        grant = "12345678-1234-4123-a123-123456789abc"
        session = "12345678-1234-4123-b123-123456789abc"
        base = f"/api/v1/private-shares/{grant}/files/12/{session}"
        for config in CONFIGS:
            source = config.read_text()
            locations = re.findall(r"location ~ (\S+) \{([^}]+)\}", source)
            routes = [base + suffix for suffix in ("/content", "/content/", "/Content")]
            routes.append(base.replace("/v1/private-shares/", "/V1/Private-Shares/").replace("/files/", "/Files/") + "/CONTENT")
            for route in routes:
                with self.subTest(config=config.relative_to(ROOT), route=route):
                    bodies = [body for pattern, body in locations if re.fullmatch(pattern.strip('"'), route)]
                    self.assertEqual(len(bodies), 1)
                    self.assertIn("proxy_buffering off;", bodies[0])
                    self.assertIn("proxy_max_temp_file_size 0;", bodies[0])
                    self.assertIn("proxy_set_header Range $http_range;", bodies[0])
                    self.assertIn("proxy_set_header If-Range $http_if_range;", bodies[0])
            for denied in (base + "/renew", base + "/session", base + "/content/extra", base.replace(grant, "bad") + "/content", base.replace("/12/", "/0/") + "/content"):
                self.assertFalse(any(re.fullmatch(pattern.strip('"'), denied) for pattern, _ in locations))


if __name__ == "__main__":
    unittest.main()
