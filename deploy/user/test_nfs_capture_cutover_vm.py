#!/usr/bin/env python3
"""Opt-in disposable VM: real signed fixture, PG drain, native NFS proof,
production writer image/IPC/cgroup, actual Compose stop/start; application
roles and signed public edge are synthetic, NOT stock product qualification.
Never run on any host except the explicitly prepared synthetic VM.
"""
import base64, contextlib, copy, hashlib, importlib.util, json, os, pathlib, re, runpy, shutil, socket, subprocess, tempfile
from unittest import mock
P=pathlib.Path
ROOT=P('/srv/hc-capture-cutover-qa-20261228')
ETC=P('/etc/homecloud')
PROJECT='hc-capture-cutover-qa'
NODE='node@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1'
PG='postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d'
IMAGE='hc-capture-cutover-fixture:20261228'
S=ROOT/'source'
def need(ok,message):
    if not ok: raise AssertionError(message)
def sh(argv,timeout=120):
    r=subprocess.run(argv,stdout=subprocess.PIPE,stderr=subprocess.PIPE,check=False,text=True,timeout=timeout)
    if r.returncode:raise RuntimeError(f'{argv[:5]}: {r.stderr[-3000:]} {r.stdout[-3000:]}')
    return r.stdout.strip()
def docker(*args):return sh(['/usr/bin/docker',*args])
def sha(raw):return hashlib.sha256(raw).hexdigest()
def cj(obj):return (json.dumps(obj,sort_keys=True,separators=(',',':'),ensure_ascii=True)+'\n').encode('ascii')
def write(path,raw,mode=0o600):
    with open(path,'xb') as fd:fd.write(raw);fd.flush();os.fsync(fd.fileno())
    path.chmod(mode)
def main():
    need(os.environ.get('HOMECLOUD_NFS_CAPTURE_CUTOVER_VM_FIXTURE')=='1' and os.geteuid()==0
         and socket.gethostname()=='hc110-nfs-lab','disposable fixture only')
    need(ROOT.is_dir() and ETC.is_dir() and (ROOT/'OWNED').read_text()=='capture-cutover-fixture-20261228\n',
         'fixture root not prepared')
    spec=importlib.util.spec_from_file_location('capture_worker',S/'update-worker.py');w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)
    preflight=runpy.run_path(str(S/'preflight.py'));compat=runpy.run_path(str(S/'update-compatibility.py'))
    app=ROOT/'app';app.mkdir();base=app/'fixture.json';edge=app/'edge.json';updater=ROOT/'updater';(updater/'status').mkdir(parents=True)
    (updater/'inbox').mkdir();maintenance=ETC/'maintenance';maintenance.mkdir(mode=0o711);maintenance.chmod(0o711)
    runtime=ETC/'runtime.env';write(runtime,b'CAPTURE_FIXTURE=1\n');runtime_hash=sha(runtime.read_bytes())
    # The actual native NFS pair and root profile have already been observed by
    # the fixture's guarded mount setup. This host has no production config.
    append=ETC/'external-libraries-nfs-append.json';need(append.is_file(),'exact native source fixture missing')
    source=preflight['_ext_parse_append_profile'](append.read_bytes())['nas'];source_id=preflight['_ext_append_identity'](source)
    compose_env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','HOME':'/root','RELEASE_BACKEND_IMAGE':IMAGE}
    pgdata=ROOT/'pgdata';pgdata.mkdir()
    services={'db':{'image':PG,'platform':'linux/amd64','network_mode':'none','restart':'unless-stopped',
                 'environment':{'POSTGRES_USER':'fixture','POSTGRES_DB':'fixture','POSTGRES_HOST_AUTH_METHOD':'trust'},
                 'volumes':[{'type':'bind','source':str(pgdata),'target':'/var/lib/postgresql/data','bind':{'create_host_path':False}}],
                 'healthcheck':{'test':['CMD','pg_isready','-U','fixture','-d','fixture'],'interval':'1s','timeout':'3s','retries':30}}}
    for role in ('backend','frontend','ingress'):
        services[role]={'image':IMAGE,'platform':'linux/amd64','network_mode':'none','restart':'unless-stopped',
                        'entrypoint':['node','-e','setInterval(()=>{},1000)'],
                        'healthcheck':{'test':['CMD','node','-e','process.exit(0)'],'interval':'1s','timeout':'3s','retries':10}}
    fixture_read=ROOT/'backend-fixture';fixture_read.mkdir()
    services['backend']['environment']={'FIXTURE_ROLE':'backend'}
    services['backend']['volumes']=[{'type':'bind','source':str(fixture_read),'target':'/fixture-read','read_only':True,'bind':{'create_host_path':False}}]
    write(base,cj({'name':PROJECT,'services':services}),0o644);write(edge,cj({'services':{}}),0o644)
    image_id=docker('image','inspect','--format','{{.Id}}',IMAGE)
    need(re.fullmatch('sha256:[a-f0-9]{64}',image_id),'fixture image missing')
    secret=ROOT/'fixture.pem';pub=ROOT/'fixture.der'
    sh(['openssl','genpkey','-algorithm','ED25519','-out',str(secret)]);sh(['openssl','pkey','-in',str(secret),'-pubout','-outform','DER','-out',str(pub)])
    unsigned={'format':'synthetic-signed-capture-fixture-v1','source_files':{name:sha((S/name).read_bytes()) for name in ('update-worker.py','preflight.py','update-compatibility.py')},
              'schema_migrations':['AddNfsResumableCapture1792834500000'],'image_id':image_id,'base_sha256':sha(base.read_bytes()),'edge_sha256':sha(edge.read_bytes())}
    installed=dict(unsigned,manifest_sha256=sha(cj(unsigned)));payload=cj(installed)
    lock=ROOT/'fixture-lock.json';write(lock,payload);sig=base64.b64encode(subprocess.check_output(['openssl','pkeyutl','-sign','-inkey',str(secret),'-rawin','-in',str(lock)] )).decode()
    def authority(*_args):
        w.verify_signature(lock.read_bytes(),sig,pub.read_bytes(),w.Deps())
        need(lock.read_bytes()==payload and all(sha((S/name).read_bytes())==digest for name,digest in unsigned['source_files'].items())
             and sha(base.read_bytes())==unsigned['base_sha256'] and sha(edge.read_bytes())==unsigned['edge_sha256'] and docker('image','inspect','--format','{{.Id}}',IMAGE)==image_id,'signed fixture changed')
        return installed,payload
    inventory_obj={k:{'mount':str(ROOT/(k+'-fixture'))} for k in ('ssd','hdd','upload')}
    for v in inventory_obj.values():P(v['mount']).mkdir()
    inventory=cj(inventory_obj);ssd={'mode':'on','inventory_sha256':sha(inventory)}
    cfg={'channel':'test','runtime_env':str(runtime),'compose_project_dir':str(app),'docker_config':str(ETC/'docker'),'public_host':'capture-fixture.example.test','https_port':8443}
    command=['/usr/bin/docker','compose','--project-directory',str(app),'-f',str(base)]
    def output(args,timeout=120):
        r=subprocess.run(args,env=compose_env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,check=False,text=True,timeout=timeout)
        if r.returncode:raise RuntimeError(f'{args[-5:]}: {r.stderr[-3000:]}')
        return r.stdout.strip()
    def signed_module(_config,_installed,name,**_kwargs):
        authority();return preflight if name=='preflight.py' else compat if name=='update-compatibility.py' else {}
    def normalized(_compat,rendered,binding):
        if binding is None:return rendered
        # The fixture has a locally built image, not a registry-published
        # signed production image. Normalize using its exact signed ID while
        # keeping the *actual* local-image inspection in the writer verifier.
        model=copy.deepcopy(rendered);synthetic='fixture/backend@'+image_id
        for role in ('backend','nfs-append-writer'):
            need(model['services'][role]['image']==IMAGE,'fixture local image changed')
            model['services'][role]['image']=synthetic
        model=compat['without_qualified_append_external'](model,binding['backend'],binding['append_writer'])
        model['services']['backend']['image']=IMAGE
        return model
    def mounts(_config,_deps,prefix,role,cid,service,_runtime):
        need(role=='nfs-append-writer','unexpected actual writer inspection role')
        actual=json.loads(output(prefix+['container','inspect','--format','{{json .Mounts}}',cid]))
        expected={(v['source'],v['target'],not v.get('read_only',False),'rprivate') for v in service['volumes']}
        need({(v['Source'],v['Destination'],v['RW'],v['Propagation']) for v in actual}==expected,'writer runtime mounts differ')
    def qualified(config,deps,_installed,project,roles=None,expected_receipt=None,**kwargs):
        authority();need(project==PROJECT and expected_receipt in (None,ssd),'fixture runtime changed')
        binding=w.qualified_external_compose(config,installed);cmd=w.qualified_compose_command(cfg,binding,upload_receipt=ssd)
        rendered=json.loads(output(cmd+['config','--format','json']))
        baseline=json.loads(output(command+['-f',str(edge),'config','--format','json']))
        stripped=normalized(compat,rendered,binding)
        if stripped!=baseline:
            import difflib
            print(''.join(difflib.unified_diff(json.dumps(baseline,sort_keys=True,indent=2).splitlines(True),
                    json.dumps(stripped,sort_keys=True,indent=2).splitlines(True),fromfile='synthetic base',tofile='normalized synthetic projection')),flush=True)
        need(stripped==baseline,'fixture normalized Compose mismatch')
        values={}
        for role in list(roles or ('db','backend','frontend','ingress')):
            cid=output(cmd+['ps','--all','-q',role]);need(re.fullmatch('[a-f0-9]{64}',cid),'fixture ambiguous role')
            c=json.loads(docker('container','inspect',cid))[0];need(c['Id']==cid and c['Config']['Labels']['com.docker.compose.project']==PROJECT
                and c['Config']['Labels']['com.docker.compose.service']==role and c['Config']['Image']==rendered['services'][role]['image'],'fixture role identity mismatch')
            role_hash=output(cmd+['config','--hash',role]).split()
            need(role_hash==[role,c['Config']['Labels']['com.docker.compose.config-hash']],'fixture role hash mismatch')
            status=c['State'];need(status['Status']=='running' and status['Health']['Status']=='healthy','fixture application not healthy')
            values[role]={'container_id':cid,'image_id':c['Image'],'config_hash':role_hash[1]}
        return {'manifest_sha256':installed['manifest_sha256'],'runtime_sha256':runtime_hash,'project':PROJECT,'upload':ssd,'containers':values}
    def migrations(*_args):
        cmd=w.qualified_compose_command(cfg,w.qualified_external_compose(cfg,installed),upload_receipt=ssd)
        db=output(cmd+['ps','--all','-q','db'])
        need(docker('exec',db,'psql','-XAtq','-U','fixture','-d','fixture','-c','select value from fixture_canary')=='untouched','database canary changed')
    gate=ROOT/'edge-state';write(gate,b'open\n')
    def close(*_args,**_kw):gate.write_bytes(b'closed\n');return True
    def open_gate(_c,_d,_locks,**kw):
        state=kw['capture_state'];need(state['phase']=='committing' and w.read_capture_cutover(maintenance)==state and gate.read_bytes()==b'closed\n','edge opened without exact committing receipt')
        migrations();gate.write_bytes(b'open\n');return True
    deps=w.Deps();old=None;new=None
    with contextlib.ExitStack() as stack:
        constants={'CONFIG_PATH':ETC/'update-config.json','BASE_DIR':updater}
        functions={'load_public_key':lambda:pub.read_bytes(),'verify_local_deployment':authority,'read_installed_lock':authority,
            'verify_recovery_runtime':lambda *_a,**_k:(PROJECT,runtime_hash),'read_upload_lifecycle_inventory':lambda:(ROOT,inventory_obj,inventory),
            'read_upload_lifecycle_contract':lambda *_a:ssd,'load_signed_module':signed_module,'require_clean_ssd_baseline':lambda *_a:None,
            'base_compose_command':lambda *_a,**_k:list(command),'compose_env':lambda *_a:compose_env,
            'qualified_active_site_edge':lambda *_a,**_k:{'path':str(edge)},'normalize_external_compose':normalized,
            'lock_image_refs':lambda *_a:(IMAGE,IMAGE),'verify_recovery_mounts':mounts,'read_runtime_values':lambda *_a:{'COMPOSE_PROJECT_NAME':PROJECT},
            'qualify_upload_runtime':qualified,'verify_database_migrations':migrations,'close_active_site_edge':close,'open_active_site_edge':open_gate}
        for name,value in {**constants,**functions}.items():stack.enter_context(mock.patch.object(w,name,value))
        plan=preflight['qualify_external_append_sources'](ETC/'external-libraries.json',ETC/'external-libraries-nfs.json',append,
             protected_paths=[ROOT,ETC,updater])
        write(ETC/'external-libraries.compose.json',cj(plan))
        locks=w.acquire_operation_locks();stack.callback(w.release_operation_locks,locks)
        try:
            binding=w.qualified_external_compose(cfg,installed);cmd=w.qualified_compose_command(cfg,binding,upload_receipt=ssd)
            output(cmd+['up','--detach','--no-build','--pull','never','--wait','--wait-timeout','60'])
            db=output(cmd+['ps','--all','-q','db'])
            sql="create table fixture_canary(value text); insert into fixture_canary values ('untouched'); create table upload_sessions(status text); create table ssd_finalization_operations(state text, \"cleanupState\" text); create table file_copy_operations(state text); create table external_library_uploads(state text); create table nfs_append_operations(phase text);"
            docker('exec',db,'psql','-v','ON_ERROR_STOP=1','-U','fixture','-d','fixture','-c',sql)
            old=w.register_qualified_append_generation(cfg,deps,installed,PROJECT,binding)
            need(old['sourceIdentity']==source_id,'wrong old source')
            print('ACTUAL_SIGNED_FIXTURE_OLD_WRITER',old['generationId'],flush=True)
            args=(cfg,deps,locks,installed,payload,PROJECT,ssd,inventory,runtime_hash,maintenance)
            # Actual stopped publication, then injected abrupt handoff failure.
            with mock.patch.object(w,'capture_begin_start',side_effect=OSError('fixture power loss after publication')):
                try:w.drive_capture_cutover(*args,None);raise AssertionError('fault not reached')
                except OSError as e:need(str(e)=='fixture power loss after publication','unexpected failure')
            state=w.read_capture_cutover(maintenance)
            need(state['phase']=='published' and (maintenance/'maintenance.inhibit').exists()
                 and not docker('ps','--quiet','--filter','label=com.docker.compose.project='+PROJECT),'old stack not completely stopped')
            print('ACTUAL_SIGNED_FIXTURE_PUBLISHED_CLOSED_REPLAY',flush=True)
            with mock.patch.object(w,'capture_mark_committing',side_effect=OSError('fixture power loss after real app startup')):
                try:w.drive_capture_cutover(*args,state);raise AssertionError('fault not reached')
                except OSError as e:need(str(e)=='fixture power loss after real app startup','unexpected failure')
            state=w.read_capture_cutover(maintenance);need(state['phase']=='starting' and not (maintenance/'maintenance.inhibit').exists(),'starting handoff not durable')
            new=w.append_ledger_read(w.append_ledger_directory(),'active.json');need(new['generationId']!=old['generationId'] and new['sourceIdentity']==old['sourceIdentity'],'new writer identity not proved')
            print('ACTUAL_SIGNED_FIXTURE_STARTED_REPLAY',new['generationId'],flush=True)
            w.drive_capture_cutover(*args,state)
            need(w.read_capture_cutover(maintenance) is None and gate.read_bytes()==b'open\n','cutover not retired')
            need(w.append_ledger_read(w.append_ledger_directory(),'active.json')==new
                 and w.append_ledger_read(w.append_ledger_directory(),'retired-'+old['generationId']+'.json')==dict(old,phase='retired'),'writer replay replaced a proved generation')
            migrations();print('ACTUAL_NATIVE_CUTOVER_SIGNED_FIXTURE_PASS',old['generationId'],new['generationId'],flush=True)
        finally:
            # Remove exact project containers only; no global prune or removal.
            ids=docker('ps','--all','--quiet','--no-trunc','--filter','label=com.docker.compose.project='+PROJECT).splitlines()
            for cid in ids:
                need(re.fullmatch('[a-f0-9]{64}',cid),'invalid cleanup ID')
                docker('rm','-f','-v',cid)
if __name__=='__main__':main()
