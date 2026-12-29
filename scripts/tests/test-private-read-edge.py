#!/usr/bin/env python3
"""Disposable real pinned nginx chain test (explicit local qualification, no ports)."""
from pathlib import Path
import argparse, runpy, shutil, subprocess, tempfile, uuid

ROOT=Path(__file__).resolve().parents[2]
def run(*args, capture=False, check=True):
    return subprocess.run(args, check=check, text=True, capture_output=capture)
def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--nginx-image',required=True)
    parser.add_argument('--node-image',required=True)
    parser.add_argument('--frontend',type=Path,default=ROOT/'frontend/nginx.conf.template')
    args=parser.parse_args()
    suffix=uuid.uuid4().hex[:12];net='hc-private-edge-'+suffix;edge=net+'-nginx';mock=net+'-mock'
    try:
        run('docker','network','create','--internal',net,capture=True)
        with tempfile.TemporaryDirectory(prefix='hc-private-edge-') as name:
            out=Path(name)
            m=runpy.run_path(str(ROOT/'deploy/site-edge/maintenance_contract.py'))
            legacy=(ROOT/'deploy/ingress/default.conf.template').read_text()
            upgrade=(ROOT/'deploy/ingress/upgrade.conf').read_text()
            maps,outer,inner=m['render_private_transport'](legacy,(ROOT/'deploy/site-edge/maintenance-admin.html').read_bytes())
            def common(s):
                return s.replace('${PUBLIC_HOST}','hc.test').replace('/etc/nginx/tls/current/fullchain.pem','/fixture/cert.pem').replace('/etc/nginx/tls/current/privkey.pem','/fixture/key.pem').replace(m['PRIVATE_INGRESS_SOCKET'],'/tmp/hc-proof/ingress.sock')
            outer=common(outer).replace('listen 80 default_server;', 'listen 18081 default_server;').replace('listen 443 ssl','listen 18443 ssl').replace('/run/homecloud-site-edge/READY','/tmp/hc-proof/READY').replace('/run/homecloud-site-manual/OPEN','/tmp/hc-proof/OPEN').replace('/usr/share/homecloud-site-edge/','/fixture/')
            inner=common(inner).replace('127.0.0.1:80 default_server;', '127.0.0.1:18082 default_server;').replace('127.0.0.1:443 ssl','127.0.0.1:18444 ssl').replace('http://frontend:80;','http://127.0.0.1:18080;')
            frontend=args.frontend.read_text().replace('${INGRESS_PROXY_IP}','127.0.0.1').replace('listen 80;','listen 127.0.0.1:18080;').replace('http://backend:3000','http://mock:19090')
            for role,conf in [('outer',upgrade+maps+outer),('inner',upgrade+inner),('frontend',frontend)]:
                (out/f'{role}.conf').write_text(f'pid /tmp/hc-proof/{role}.pid;\nerror_log stderr notice;\nevents {{ worker_connections 64; }}\nhttp {{ include /etc/nginx/mime.types; client_body_temp_path /tmp/hc-proof/{role}-body; proxy_temp_path /tmp/hc-proof/{role}-proxy;\n{conf}\n}}\n')
            for name in ['maintenance.html','maintenance.json','maintenance-admin.html']:
                shutil.copyfile(ROOT/'deploy/site-edge'/name,out/name)
            run('openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=hc.test','-keyout',str(out/'key.pem'),'-out',str(out/'cert.pem'),capture=True)
            run('docker','run','-d','--pull','never','--network',net,'--network-alias','mock','--name',mock,'--entrypoint','sh',args.node_image,'-c','while :; do sleep 60; done',capture=True)
            run('docker','cp',str(ROOT/'scripts/tests/private-read-edge-fixture.cjs'),mock+':/tmp/proof.cjs',capture=True)
            run('docker','exec','-d',mock,'node','/tmp/proof.cjs','server')
            run('docker','run','-d','--pull','never','--network',net,'--network-alias','edge','--name',edge,'--entrypoint','sh',args.nginx_image,'-c','while :; do sleep 60; done',capture=True)
            run('docker','cp',str(out)+ '/.',edge+':/fixture',capture=True)
            run('docker','exec',edge,'sh','-ec','mkdir -p /tmp/hc-proof; touch /tmp/hc-proof/READY /tmp/hc-proof/OPEN; for role in frontend inner outer; do mkdir -p /tmp/hc-proof/$role-body /tmp/hc-proof/$role-proxy; nginx -t -c /fixture/$role.conf; nginx -c /fixture/$role.conf; done; nginx -v')
            proc=subprocess.Popen(['docker','exec',mock,'timeout','35','node','/tmp/proof.cjs','client'],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
            try:
                paused=False
                for line in proc.stdout:
                    print(line.rstrip(),flush=True)
                    if line.startswith('PAUSED '):
                        paused=True
                        state=run('docker','exec',edge,'sh','-ec','for role in frontend inner outer; do echo "$role"; find /tmp/hc-proof/$role-proxy -type f; done',capture=True).stdout
                        print(state,flush=True)
                        assert state.splitlines()==['frontend','inner','outer'],state
                assert proc.wait(timeout=30)==0 and paused,'fixture client failed'
            finally:
                if proc.poll() is None:proc.kill()
    finally:
        run('docker','rm','-f','-v',edge,mock,check=False,capture=True)
        run('docker','network','rm',net,check=False,capture=True)
if __name__=='__main__':main()
