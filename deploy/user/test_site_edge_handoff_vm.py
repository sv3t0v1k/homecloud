#!/usr/bin/env python3
"""Opt-in disposable VM loopback handoff/recovery, synthetic signed authority.

Uses actual pinned nginx containers, real Compose overlay/public port mappings,
real root FS journal and exact Docker adapter. A disposable Ed25519 key signs
synthetic generations; application/DB health and PG drain authority remain
fixture-specific. This is not a stock product update. Never use
on a production host; hard guard the disposable VM identity and loopback ports.
"""
from contextlib import ExitStack, contextmanager
import base64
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
NODE='node@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1'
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
        values={'COMPOSE_PROJECT_NAME':project,'PUBLIC_HOST':'hc.example','PUBLIC_BIND_IP':'127.0.0.1','PUBLIC_HTTP_PORT':str(http_port),'PUBLIC_HTTPS_PORT':str(https_port),
                'TLS_CERT_DIR':str(tls),'ACME_WEBROOT_DIR':str(acme)}
        runtime_hash=hashlib.sha256(worker.canonical(values).encode()).hexdigest()
        config={'compose_project_dir':str(app),'public_host':'hc.example','https_port':https_port}
        hashes={path:hashlib.sha256((SOURCE/path).read_bytes()).hexdigest() for path in (*worker.SITE_EDGE_ENROLLMENT_ASSETS,*legacy_paths)}
        image_id=inspect(original)['Image'];unsigned={'format':'homecloud-ci-candidate-v1','source_files':hashes,
             'fixture_project':project,'fixture_generation':1,
             'production_qualification':{'runtime':{'ingress':{'platform_digest':IMAGE.rsplit('@',1)[1],'config_digest':'sha256:f3d1edf532955afec350ee54607b73577ca08e4e4a7b531fd34c1cd13429b56e'}}}}
        private_key=root/'fixture-signing.pem';public_key=root/'fixture-public.der'
        subprocess.run(['openssl','genpkey','-algorithm','ED25519','-out',str(private_key)],check=True,timeout=10)
        subprocess.run(['openssl','pkey','-in',str(private_key),'-pubout','-outform','DER','-out',str(public_key)],check=True,timeout=10)
        evidence=app/worker.RELEASE_EVIDENCE_DIR;evidence.mkdir(mode=0o700)
        current={}
        def sign_generation(unsigned):
            signed_lock=dict(unsigned,manifest_sha256=hashlib.sha256(worker.canonical(unsigned).encode()).hexdigest())
            payload=worker.canonical(signed_lock).encode()
            (evidence/'release-lock.json').write_bytes(payload);(evidence/'release-lock.json').chmod(0o600)
            signature=subprocess.check_output(['openssl','pkeyutl','-sign','-inkey',str(private_key),'-rawin','-in',str(evidence/'release-lock.json')],timeout=10)
            (evidence/'release-lock.json.sig').write_bytes(base64.b64encode(signature));(evidence/'release-lock.json.sig').chmod(0o600)
            current['lock']=signed_lock;current['payload']=payload
            return signed_lock['manifest_sha256']
        identity=sign_generation(unsigned);upload={'mode':'off'}
        def current_authority(*_args):
            payload=current['payload'];signature=(evidence/'release-lock.json.sig').read_text()
            worker.verify_signature(payload,signature,public_key.read_bytes(),worker.Deps())
            return current['lock'],payload
        def fixture_compose(config,*args,include_site_edge=True,**_kwargs):
            selected=list(command)
            if include_site_edge:
                active=worker.qualified_active_site_edge(config)
                if active is not None:selected+=['-f',active['path']]
            return selected+list(args)
        def fixture_parents(path):
            check(path.is_absolute() and path.is_relative_to(root),'path escaped fixture')
            for parent in reversed(path.parents):
                if parent.is_relative_to(root):worker.verify_deployment_directory(parent)
        def observe(_config,_deps,_installed,_project,**kwargs):
            cid=svc_id('ingress');actual=inspect(cid)
            check(actual['State']['Health']['Status']=='healthy','synthetic ingress not healthy')
            check(inspect(front)['State']['StartedAt']==front_start,'synthetic frontend unexpectedly restarted')
            return {'manifest_sha256':current['lock']['manifest_sha256'],'runtime_sha256':runtime_hash,'project':project,'upload':upload,
                    'containers':{'ingress':{'container_id':cid,'image_id':actual['Image'],'config_hash':actual['Config']['Labels']['com.docker.compose.config-hash']}}}
        @contextmanager
        def drained(*_args): yield lambda:None # actual PG drain verified separately
        with ExitStack() as stack:
            for key,val in {'CONFIG_PATH':etc/'update-worker.json','BASE_DIR':updater}.items():
                stack.enter_context(mock.patch.object(worker,key,val))
            for key,val in {'verify_deployment_parents':fixture_parents,'load_public_key':lambda:public_key.read_bytes(),
                'read_installed_lock':current_authority,'verify_local_deployment':current_authority,
                'validate_lock':lambda *_args,**_kwargs:None,
                'verify_recovery_runtime':lambda *_args,**_kwargs:(project,runtime_hash),
                'read_runtime_values':lambda *_args:values,'read_upload_lifecycle_contract':lambda *_args:upload,
                'qualify_upload_runtime':observe,'compose_command':fixture_compose,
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
            # Native ACTIVE promotion with real ephemeral signed retained lock,
            # actual backend-uid marker operations and exact same endpoint.
            intent=prepare();ops=adapter();ready=worker.drive_site_edge_enrollment(config,deps,locks,ops)
            check(ready['phase']=='PRIVATE_READY','active fixture did not reach closed private readiness')
            worker.publish_site_edge_active(config,deps,locks,ready,ops)
            check(worker.open_active_site_edge(config,deps,locks) and probe('/share/fixture-valid')[0]==200,'active public endpoint not restored')
            active=worker.qualified_active_site_edge(config,deps=deps)
            edge_id=ready['edge_container'];start_nonce=docker('exec',edge_id,'cat','/run/homecloud-site-edge/START')
            check(docker('exec',edge_id,'cat','/run/homecloud-site-edge/READY')==start_nonce+' '+identity,'active signed READY record differs')
            check(active['manual'].is_dir() and (active['manual']/'AVAILABLE').exists(),'manual marker not available after active promotion')
            marker_source=SOURCE/'backend/src/uploads/site-maintenance-marker.ts'
            check(marker_source.is_file(),'exact backend manual marker code unavailable')
            def set_manual(closed):
                script='import {SiteMaintenanceMarkerStore} from "/fixture/site-maintenance-marker.ts";const s=new SiteMaintenanceMarkerStore("/run/homecloud-update/inbox");const before=await s.status();const after=await s.setClosed(before,'+('true' if closed else 'false')+');if(!after.available||after.closed!=='+('true' if closed else 'false')+')process.exit(2);console.log(JSON.stringify({available:after.available,closed:after.closed}));'
                output=docker('run','--rm','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--user','1001:65533',
                    '--mount',f'type=bind,src={updater/"inbox"},dst=/run/homecloud-update/inbox',
                    '--mount',f'type=bind,src={marker_source},dst=/fixture/site-maintenance-marker.ts,readonly',
                    NODE,'node','--no-warnings','--experimental-transform-types','--input-type=module','-e',script)
                check(json.loads(output)=={'available':True,'closed':closed},'backend uid manual marker not confirmed')
            set_manual(True)
            check(probe('/share/fixture-valid',Accept='text/html')[0]==503 and probe('/maintenance-admin',Accept='text/html')[0]==200,'manual-only recovery route differs')
            check(worker.close_active_site_edge(config,deps,lock_fds=locks),'automatic edge close not confirmed')
            inhibitor=etc/'maintenance'/'maintenance.inhibit';worker.write_private_file(inhibitor,b'fixture maintenance\n',0o600,gid=worker.ROOT_GID)
            check(probe('/maintenance-admin',Accept='text/html')[0]==503,'host automatic closure exposed manual recovery')
            try:worker.open_active_site_edge(config,deps,locks);raise AssertionError('automatic host cause opened')
            except worker.Refusal:pass
            # The exact outer process restarts with a new nonce and stays closed
            # while the original automatic cause still exists.
            docker('restart','--time','5',edge_id)
            import time
            deadline=time.monotonic()+15
            while True:
                try:
                    if probe('/')[0]==503:break
                except OSError:pass
                check(time.monotonic()<deadline,'cold edge maintenance listener unavailable');time.sleep(.2)
            restarted=docker('exec',edge_id,'cat','/run/homecloud-site-edge/START');check(restarted!=start_nonce,'cold edge reused prior boot nonce')
            inhibitor.unlink();worker.fsync_dir(inhibitor.parent)
            check(worker.open_active_site_edge(config,deps,locks) and probe('/maintenance-admin',Accept='text/html')[0]==200
                  and probe('/share/fixture-valid',Accept='text/html')[0]==503,'host reopen incorrectly reset independent manual closure')
            set_manual(False)
            check(probe('/share/fixture-valid')[0]==200,'same public link unavailable after manual resume')
            print('SITE_EDGE_ACTUAL_ACTIVE_MANUAL_AND_BOOT_NONCE_PASS',flush=True)
            # A second same-contract signed app generation uses the same fixed
            # private overlay, keeps exact outer ID+StartedAt through writer stop
            # and new ingress, then opens only for its NEW manifest.
            outer_started=inspect(edge_id)['State']['StartedAt'];old_inner=svc_id('ingress')
            check(worker.close_active_site_edge(config,deps,lock_fds=locks),'update host closure not confirmed')
            worker.write_private_file(inhibitor,b'fixture writer stop\n',0o600,gid=worker.ROOT_GID)
            private_command=fixture_compose(config)
            check(private_command[-2:]==['-f',active['path']],'next generation did not use active private overlay')
            run(private_command+['stop','ingress','frontend'],timeout=60)
            check(probe('/share/fixture-valid',Accept='text/html')[0]==503 and probe('/api/v1/files/1/download',Range='bytes=1-2')[0]==503,
                  'independent edge did not survive complete app stop')
            next_manifest=sign_generation(dict(unsigned,fixture_generation=2))
            run(private_command+['up','--detach','--force-recreate','--wait','--wait-timeout','60','frontend','ingress'],timeout=90)
            front=svc_id('frontend');front_start=inspect(front)['State']['StartedAt'];new_inner=svc_id('ingress')
            check(new_inner!=old_inner and not inspect(new_inner)['HostConfig']['PortBindings'],'next private ingress unexpectedly published ports')
            inhibitor.unlink();worker.fsync_dir(inhibitor.parent)
            check(worker.open_active_site_edge(config,deps,locks) and probe('/share/fixture-valid')[0]==200,'next signed generation did not reopen')
            check(inspect(edge_id)['State']['StartedAt']==outer_started and docker('exec',edge_id,'cat','/run/homecloud-site-edge/READY')==restarted+' '+next_manifest,
                  'outer recreated or next generation not bound to exact current boot')
            print('SITE_EDGE_ACTUAL_SAME_CONTRACT_NEXT_GENERATION_APP_STOP_PASS',flush=True)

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
