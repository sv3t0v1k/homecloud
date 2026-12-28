#!/usr/bin/env python3
"""Check private archive and viewer routes at both nginx layers."""

import hashlib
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

    def test_scoped_private_share_alias_reuses_exact_qualified_edge(self):
        grant = "12345678-1234-4123-a123-123456789abc"
        session = "12345678-1234-4123-b123-123456789abc"
        alias = f"/api/v1/uploads/session/hc-private-v1-{grant}.12.{session}"
        canonical = f"/api/v1/private-shares/{grant}/files/12/{session}"
        # The retained site edge is authorized by these exact signed bytes.
        # An intentionally qualified edge rotation must change this baseline
        # through its independent protocol, not an ordinary app release.
        expected = {
            "deploy/ingress/default.conf.template": "7613e9266cbf7fa33c15663dc59fb744b644f752887ad821aa62e4529412597a",
            "deploy/ingress/upgrade.conf": "02f00e4e0705614de600282bc721b620d0f2b2e8cf44bc3d05723ca274154d9f",
            "deploy/site-edge/maintenance_contract.py": "21c711c61b2282ec0982fbadc16c68b37b494d84f2bc66e01e985d22429cabf0",
            "deploy/site-edge/maintenance.html": "f8a4aa19375f731901d7d82eda4d2a354682b73d3e99217bec9c8649153937b7",
            "deploy/site-edge/maintenance.json": "992ff106da4ca43b3f715402640e2117bf3f3767cc781c8c474b85a7d1ae7042",
            "deploy/site-edge/maintenance-admin.html": "b42a65ad898288fd18efcfed7aa38a3cafc21c845089902c61ecf9f4b0705def",
        }
        for name, digest in expected.items():
            self.assertEqual(hashlib.sha256((ROOT / name).read_bytes()).hexdigest(), digest, name)
        for config in CONFIGS:
            source = config.read_text()
            locations = re.findall(r'location ~ "(.*?)" \{', source)
            self.assertTrue(any(re.fullmatch(pattern, alias + "/complete") for pattern in locations))
        frontend = CONFIGS[0].read_text()
        # The private rewrite must be selected before the generic streaming route.
        self.assertIn("hc-private-v1-", frontend)
        self.assertIn("/api/v1/private-shares/$1/files/$2/$3/content break;", frontend)
        self.assertIn("/api/v1/private-shares/$1/files/$2/$3/renew break;", frontend)
        self.assertIn("/api/v1/private-shares/$1/files/$2/$3/session break;", frontend)
        self.assertIn('if ($request_method !~ ^(GET|HEAD)$) { return 405; }', frontend)
        self.assertIn('if ($request_method != POST) { return 405; }', frontend)
        self.assertIn('if ($request_method != DELETE) { return 405; }', frontend)


if __name__ == "__main__":
    unittest.main()
