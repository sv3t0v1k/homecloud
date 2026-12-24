#!/usr/bin/env python3
"""Opt-in disposable VM loopback handoff/recovery, synthetic signed authority.

Uses actual pinned nginx containers, real Compose overlay/public port mappings,
real root FS journal and exact Docker adapter. The signature, DB migrations and
PG drain are synthetic here (their separate tests remain required). Never use
on a production host; hard guard the disposable VM identity and loopback ports.
"""
from contextlib import ExitStack, contextmanager
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import tempfile
import uuid
from unittest import mock

SOURCE=Path(__file__).resolve().parents[2]
IMAGE='ghcr.io/sv3t0v1k/homecloud-sec03-ingress@sha256:a293144287ad2034ed93a5e0b81f68ff2c6aae913a72dffd5516164db63909c2'
spec=importlib.util.spec_from_file_location('update_worker',SOURCE/'deploy/user/update-worker.py')
worker=importlib.util.module_from_spec(spec);spec.loader.exec_module(worker)


def check(value,message):
    if not value: raise AssertionError(message)


def port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0));return sock.getsockname()[1]


def run(args,**kw):
    return subprocess.check_output(args,timeout=kw.get('timeout',60)).decode().strip()


def main():
    check(os.environ.get('HOMECLOUD_SITE_EDGE_VM_FIXTURE')=='1' and os.geteuid()==0
          and socket.gethostname()=='hc110-nfs-lab','disposable VM root fixture only')
    root=Path(tempfile.mkdtemp(prefix='hc110-site-edge-cutover-',dir='/var/tmp')).resolve()
    project='hc-edge-lab-'+uuid.uuid4().hex[:8];identity=hashlib.sha256(project.encode()).hexdigest()
    app=root/'app';app.mkdir();etc=root/'etc';etc.mkdir(mode=0o700)
    updater=root/'updater';(updater/'status'/'archive').mkdir(parents=True,mode=0o700)
    (updater/'inbox').mkdir(mode=0o770);os.chown(updater/'inbox',0,worker.GID);os.chmod(updater/'inbox',0o770);(etc/'maintenance').mkdir();(etc/'maintenance').chmod(0o711)
    http_port,https_port=port(),port()
    while https_port==http_port: https_port=port()
    tls=root/'tls';(tls/'current').mkdir(parents=True);acme=root/'acme';acme.mkdir()
    subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=hc.example',
                    '-keyout',str(tls/'current'/'privkey.pem'),'-out',str(tls/'current'/'fullchain.pem')],
                   stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True,timeout=15)
    legacy_paths=('deploy/ingress/default.conf.template','deploy/ingress/upgrade.conf','deploy/ingress/19-validate-public-host.sh')
    for path in legacy_paths:
        target=app/path;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes((SOURCE/path).read_bytes());target.chmod(0o755 if path.endswith('.sh') else 0o644)
    frontend=root/'frontend.conf';frontend.write_text('server { listen 80; location / { return 200 "site-edge fixture"; } }\n');frontend.chmod(0o644)
    compose=app/'fixture.json'
    compose.write_text(json.dumps({'name':project,'services':{
        'frontend':{'image':IMAGE,'volumes':[f'{frontend}:/etc/nginx/conf.d/default.conf:ro'],
                    'healthcheck':{'test':['CMD-SHELL','wget -q -O /dev/null http://127.0.0.1/'],'interval':'1s','timeout':'3s','retries':10}},
        'ingress':{'image':IMAGE,'platform':'linux/amd64','environment':{'PUBLIC_HOST':'hc.example','NGINX_ENVSUBST_FILTER':'^PUBLIC_HOST$'},
                   'ports':[f'127.0.0.1:{http_port}:80',f'127.0.0.1:{https_port}:443'],
                   'volumes':[f'{app/legacy_paths[0]}:/etc/nginx/templates/default.conf.template:ro',
                              f'{app/legacy_paths[1]}:/etc/nginx/conf.d/upgrade.conf:ro',
                              f'{app/legacy_paths[2]}:/docker-entrypoint.d/19-validate-public-host.sh:ro',
                              f'{tls}:/etc/nginx/tls:ro',f'{acme}:/var/www/acme:ro'],
                   'depends_on':{'frontend':{'condition':'service_healthy'}},'restart':'unless-stopped',
                   'healthcheck':{'test':['CMD-SHELL','wget --no-check-certificate -q -O /dev/null --header="Host: hc.example" https://127.0.0.1/'],'interval':'1s','timeout':'3s','retries':10}}
    }}))
    command=['/usr/bin/docker','compose','--project-directory',str(app),'-f',str(compose)]
    def docker(*args): return run(['/usr/bin/docker',*args])
    def inspect(cid): return json.loads(docker('container','inspect',cid))[0]
    def svc_id(name): return run(command+['ps','--all','-q',name])
    def probe(uri,**headers):
        conn=http.client.HTTPSConnection('127.0.0.1',https_port,timeout=4,context=ssl._create_unverified_context())
        try:
            conn.request('GET',uri,headers={'Host':'hc.example',**headers})
            resp=conn.getresponse();return resp.status,{k.lower():v for k,v in resp.getheaders()},resp.read()
        finally: conn.close()
    try:
        run(command+['up','--detach','--wait','--wait-timeout','30'],timeout=60)
        original=svc_id('ingress');front=svc_id('frontend');front_start=inspect(front)['State']['StartedAt']
        check(probe('/')[0]==200,'legacy fixture not ready')
        values={'PUBLIC_HOST':'hc.example','PUBLIC_BIND_IP':'127.0.0.1','PUBLIC_HTTP_PORT':str(http_port),'PUBLIC_HTTPS_PORT':str(https_port),
                'TLS_CERT_DIR':str(tls),'ACME_WEBROOT_DIR':str(acme)}
        runtime_hash=hashlib.sha256(worker.canonical(values).encode()).hexdigest()
        config={'compose_project_dir':str(app),'public_host':'hc.example','https_port':https_port}
        hashes={path:hashlib.sha256((SOURCE/path).read_bytes()).hexdigest() for path in (*worker.SITE_EDGE_ENROLLMENT_ASSETS,*legacy_paths)}
        image_id=inspect(original)['Image'];lock={'format':'homecloud-ci-candidate-v1','manifest_sha256':identity,'source_files':hashes,
             'production_qualification':{'runtime':{'ingress':{'platform_digest':IMAGE.rsplit('@',1)[1],'config_digest':image_id}}}}
        signed=b'synthetic-installed-authority-fixture-only';upload={'mode':'off'}
        def fixture_parents(path):
            check(path.is_absolute() and path.is_relative_to(root),'path escaped fixture')
            for parent in reversed(path.parents):
                if parent.is_relative_to(root):worker.verify_deployment_directory(parent)
        def observe(_config,_deps,_installed,_project,**kwargs):
            cid=svc_id('ingress');actual=inspect(cid)
            check(actual['State']['Health']['Status']=='healthy','synthetic ingress not healthy')
            check(inspect(front)['State']['StartedAt']==front_start,'synthetic frontend unexpectedly restarted')
            return {'manifest_sha256':identity,'runtime_sha256':runtime_hash,'project':project,'upload':upload,
                    'containers':{'ingress':{'container_id':cid,'image_id':actual['Image'],'config_hash':actual['Config']['Labels']['com.docker.compose.config-hash']}}}
        @contextmanager
        def drained(*_args): yield lambda:None # actual PG drain verified separately
        with ExitStack() as stack:
            for key,val in {'CONFIG_PATH':etc/'update-worker.json','BASE_DIR':updater}.items():
                stack.enter_context(mock.patch.object(worker,key,val))
            for key,val in {'verify_deployment_parents':fixture_parents,'load_public_key':lambda:b'fixture',
                'read_installed_lock':lambda:(lock,signed),'verify_local_deployment':lambda *_args:(lock,signed),
                'verify_recovery_runtime':lambda *_args,**_kwargs:(project,runtime_hash),
                'read_runtime_values':lambda *_args:values,'read_upload_lifecycle_contract':lambda *_args:upload,
                'qualify_upload_runtime':observe,'compose_command':lambda _config,*args,**_kwargs:command+list(args),
                'docker_prefix':lambda *_args:['/usr/bin/docker'],'verify_database_migrations':lambda *_args:None,
                'bind_ssd_drain_session':lambda *_args,**_kwargs:('fixture','fixture'),'ssd_update_drain':drained}.items():
                stack.enter_context(mock.patch.object(worker,key,val))
            status={'format':worker.STATUS_FORMAT,'manifestSha256':identity,'status':'INSTALLED','phase':'COMPLETE','updatedAt':'2026-12-24T00:00:00+00:00'}
            worker.write_private_file(updater/'status'/'archive'/worker.receipt_archive_name(status),(worker.canonical(status)+'\n').encode(),0o640,gid=worker.GID)
            locks=worker.acquire_operation_locks();stack.callback(worker.release_operation_locks,locks)
            deps=worker.Deps()
            def prepare():
                proof=worker.qualify_site_edge_enrollment_after_update(config,deps,locks)
                return worker.begin_site_edge_enrollment_intent(config,deps,locks,proof)
            def adapter():
                operations=worker.SignedSiteEdgeHandoff(config,deps,locks)
                for name in ('prove_prepared','create_edge','stop_legacy','start_closed_edge','start_private_ingress','remove_owned_edge','restore_legacy','owned_edge_if_present','private_if_present'):
                    actual=getattr(operations,name)
                    def trace(receipt,actual=actual,name=name):
                        print('FIXTURE_OPERATION',name,receipt['phase'],flush=True)
                        try: return actual(receipt)
                        except Exception as error:
                            print('FIXTURE_OPERATION_REFUSED',name,type(error).__name__,str(error),flush=True)
                            for cid in docker('ps','--all','--no-trunc','--filter','label=io.homecloud.site-edge.manifest='+identity,'--format','{{.ID}}').splitlines():
                                observed=inspect(cid)
                                print('FIXTURE_OUTER_STATE',json.dumps(observed['State']),flush=True)
                                logs=subprocess.run(['/usr/bin/docker','logs','--tail','20',cid],capture_output=True,timeout=10)
                                print('FIXTURE_OUTER_LOGS',(logs.stdout+logs.stderr).decode(errors='replace'),flush=True)
                            raise
                    setattr(operations,name,trace)
                return operations
            intent=prepare();ops=adapter();create=ops.create_edge
            def lost_reply(receipt):
                create(receipt)
                check(probe('/')[0]==200 and svc_id('ingress')==original,'legacy stopped before outer create proof')
                raise worker.Refusal('fixture lost exact create reply')
            ops.create_edge=lost_reply
            outcome=worker.drive_site_edge_enrollment(config,deps,locks,ops)
            check(outcome['outcome']=='ROLLED_BACK' and svc_id('ingress')==original and probe('/')[0]==200,
                  'lost-create rollback did not preserve original owner')
            check(not worker.site_edge_pending_path().exists(),'successful rollback left marker')
            print('SITE_EDGE_LOST_CREATE_ROLLBACK_EXACT_OWNER_PASS',flush=True)
            intent=prepare();ops=adapter()
            ready=worker.drive_site_edge_enrollment(config,deps,locks,ops)
            check(ready['phase']=='PRIVATE_READY','full handoff did not reach closed private readiness')
            first=probe('/share/fixture-valid',Accept='text/html');second=probe('/library-share/fixture-missing',Accept='text/html')
            check(first[0]==503 and second[0]==503 and first[2]==second[2] and first[1]['retry-after']=='60','closed public links differ')
            data=probe('/api/v1/files/1/download',Accept='text/html',Range='bytes=1-2')
            check(data[0]==503 and json.loads(data[2])['code']=='SITE_MAINTENANCE','closed API/Range differs')
            inner=inspect(ready['private_ingress']);edge=inspect(ready['edge_container'])
            check(not inner['HostConfig']['PortBindings'] and edge['NetworkSettings']['Ports']==ready['enrollment']['legacy_ingress']['bindings'],
                  'real public socket ownership not transferred')
            print('SITE_EDGE_ACTUAL_LOOPBACK_PORT_HANDOFF_CLOSED_PASS',flush=True)
            outcome=worker.drive_site_edge_enrollment(config,deps,locks,ops,rollback=True)
            check(outcome['outcome']=='ROLLED_BACK' and probe('/')[0]==200,'legacy rollback did not restore original endpoint')
            check(not worker.site_edge_pending_path().exists(),'rollback marker not retired')
            check(svc_id('frontend')==front and inspect(front)['State']['StartedAt']==front_start,'synthetic frontend mutated')
            print('SITE_EDGE_ACTUAL_LOOPBACK_LEGACY_ROLLBACK_PASS',flush=True)
    finally:
        # Clean only uniquely labelled fixture outer and uniquely named Compose project.
        try:
            ids=docker('ps','--all','--no-trunc','--filter','label=io.homecloud.site-edge.manifest='+identity,'--format','{{.ID}}').splitlines()
            for cid in ids:
                if cid:docker('rm','-f','-v',cid)
        finally:
            subprocess.run(command+['down','--remove-orphans','--volumes'],capture_output=True,timeout=60)
            shutil.rmtree(root)
            print('SITE_EDGE_VM_FIXTURE_CLEANUP_CONFIRMED',flush=True)


if __name__=='__main__':main()
