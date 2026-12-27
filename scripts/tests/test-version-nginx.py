#!/usr/bin/env python3
"""Long owner proof uses the existing signed site-edge completion route."""
import pathlib
import re
import unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
class VersionIngress(unittest.TestCase):
    def test_exact_routes_and_matched_budgets(self):
        pattern=r"^/api/v1/uploads/session/(?:version-admit|version-restore-[1-9][0-9]*)/complete$"
        paths=("/api/v1/uploads/session/version-admit/complete","/api/v1/uploads/session/version-restore-123/complete")
        for path in paths:self.assertRegex(path,pattern)
        for path in ("/api/v1/uploads/session/uuid/complete","/api/v1/uploads/version-session/recover","/api/v1/uploads/session/version-restore-0/complete","/api/v1/uploads/session/version-admit/complete/extra"):
            self.assertNotRegex(path,pattern)
        outer=(ROOT/"deploy/ingress/default.conf.template").read_text()
        for path in paths:
            matches=[body for regex,body in re.findall(r'location ~ "([^"]+)"\s*\{([^}]+)\}',outer) if re.fullmatch(regex,path)]
            self.assertEqual(len(matches),1)
            self.assertIn("proxy_read_timeout 3600s;",matches[0])
            self.assertIn("proxy_pass http://frontend:80;",matches[0])
        self.assertEqual(outer.count("proxy_pass http://frontend:80;"),3)
        self.assertNotIn("930s;",outer)
        source=(ROOT/"frontend/nginx.conf.template").read_text()
        block=re.search(re.escape(f'location ~ "{pattern}" {{')+r'(.*?)\n  \}',source,re.S).group(1)
        for directive in ("client_max_body_size 64k;","client_body_timeout 15s;","proxy_read_timeout 930s;","proxy_send_timeout 30s;","proxy_ignore_client_abort off;","proxy_pass http://backend:3000;","rewrite ^/api/v1/uploads/session/version-admit/complete$ /api/v1/uploads/version-session break;","rewrite ^/api/v1/uploads/session/version-restore-([1-9][0-9]*)/complete$ /api/v1/file-versions/$1/restore break;"):
            self.assertIn(directive,block)
        self.assertEqual(source.count("proxy_read_timeout 930s;"),1)
if __name__=='__main__':unittest.main()
