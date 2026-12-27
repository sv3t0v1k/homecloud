#!/usr/bin/env python3
"""The long proof route is exact and identical at both ingress hops."""
import pathlib
import re
import unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
class VersionIngress(unittest.TestCase):
    def test_exact_routes_and_matched_budgets(self):
        pattern=r'^/api/v1/(?:uploads/version-session|file-versions/[1-9][0-9]*/restore)$'
        self.assertRegex('/api/v1/uploads/version-session',pattern)
        self.assertRegex('/api/v1/file-versions/123/restore',pattern)
        for path in ('/api/v1/uploads/session','/api/v1/uploads/version-session/recover','/api/v1/file-versions/1/delete','/api/v1/file-versions/0/restore','/api/v1/file-versions/1/restore/extra'):
            self.assertNotRegex(path,pattern)
        for filename,upstream in [('frontend/nginx.conf.template','backend:3000'),('deploy/ingress/default.conf.template','frontend:80')]:
            source=(ROOT/filename).read_text()
            block=re.search(re.escape(f'location ~ "{pattern}" {{')+r'(.*?)\n  \}',source,re.S).group(1)
            for directive in ('client_max_body_size 64k;','client_body_timeout 15s;','proxy_read_timeout 930s;','proxy_send_timeout 30s;','proxy_ignore_client_abort off;',f'proxy_pass http://{upstream};'):
                self.assertIn(directive,block)
            self.assertEqual(source.count('proxy_read_timeout 930s;'),1)
if __name__=='__main__':unittest.main()
