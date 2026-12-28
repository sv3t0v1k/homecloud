#!/usr/bin/env python3
"""Disposable signed KVM replacement fixture; never a product operator command."""
import datetime as dt
import hashlib
import http.client
import json
import os
from pathlib import Path
import re

import socket
import ssl
import stat
import subprocess as sp
import uuid

CFG = Path('/etc/homecloud')
BASE = Path('/var/lib/hc-rehearsal')
MARKER = Path('/etc/hc-fixture-replacement-first-boot.json')
SECRETS = Path('/etc/hc-fixture-replacement-secrets.json')
MOUNTS = {'oldsource': Path('/mnt/homecloud-external/archive'),
          'snapshot': Path('/mnt/hc-replacement-snapshot/archive'),
          'journal': Path('/mnt/homecloud-guest-registry'),
          'offsite': Path('/mnt/hc-replacement-offsite')}
SUFFIX = dict(oldsource='O', snapshot='C', journal='J', offsite='F')
WORKER = '/usr/local/sbin/homecloud-user-update'
HEX = r'[0-9a-f]{64}'
GEN = r'hc_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{16}'
FIXTURE_QUOTA_BYTES = 65536


def need(ok, stage):
    if not ok:
        raise RuntimeError('replacement preparation refused: '+stage)


def run(*argv, timeout=180):
    out = sp.run(argv, stdout=sp.PIPE, stderr=sp.PIPE, timeout=timeout,
                 env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','HOME':'/root','LANG':'C.UTF-8'})
    need(out.returncode == 0, 'native operation '+Path(argv[0]).name)
    return out.stdout


def txt(*argv):
    return run(*argv).decode().strip()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def enc(obj):
    return json.dumps(obj,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')


def syncdir(path):
    fd = os.open(path, os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try: os.fsync(fd)
    finally: os.close(fd)


def write(path, raw):
    fd = os.open(path, os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd,'wb') as f:
        f.write(raw); f.flush(); os.fsync(f.fileno())
    syncdir(path.parent)


def mkdir_private(path):
    path.mkdir(mode=0o700,parents=True,exist_ok=True)
    s=path.lstat()
    need(path.resolve()==path and stat.S_ISDIR(s.st_mode) and s.st_uid==s.st_gid==0 and stat.S_IMODE(s.st_mode)==0o700,'private directory')


def prepare_source_archive_root(remote,source_key):
    # The signed publisher claims a fresh generation below already-approved
    # directories. Provision each fixed parent explicitly with private mode.
    need(source_key=='archive','fixture recovery source scope')
    for path in (remote,remote/'external-v1',remote/'external-v1'/source_key):
        mkdir_private(path)


def private(path):
    s=path.lstat()
    need(path.resolve()==path and stat.S_ISREG(s.st_mode) and s.st_uid==s.st_gid==0 and s.st_nlink==1 and stat.S_IMODE(s.st_mode)==0o600,'private record')
    return path.read_bytes()


def guard(p, disk_uuids, source_key):
    need(os.geteuid()==0 and os.uname().sysname=='Linux' and source_key=='archive','fixture scope')
    need(re.fullmatch(r'[0-9a-f]{12}',p['id']) and p['ssd'] is True and p['host']=='hc-ui-update-'+p['id'],'fixture identity')
    need(socket.gethostname()==p['host'] and Path('/proc/sys/kernel/hostname').read_text().strip()==p['host'] and Path('/sys/class/dmi/id/product_serial').read_text().strip()=='hc-'+p['id'] and txt('systemd-detect-virt','--vm') in ('kvm','qemu') and Path('/proc/1/comm').read_text().strip()=='systemd','disposable guest')
    need(json.loads(private(Path('/etc/hc-fixture.json')))==p,'fixture plan')
    plan=json.loads(private(Path('/etc/hc-replacement-disks.json')))
    need(set(disk_uuids)==set(MOUNTS) and all(plan[k]==v for k,v in disk_uuids.items()),'disk plan')
    need(all(str(uuid.UUID(v,version=4))==v for v in disk_uuids.values()) and len(set(disk_uuids.values())|set(p['disks'].values()))==len(disk_uuids)+len(p['disks']),'distinct disk UUIDs')
    need(not os.path.lexists(MARKER) and not os.path.lexists(SECRETS),'fixture already prepared')
    devices={}
    for key,u in disk_uuids.items():
        dev=Path('/dev/disk/by-uuid',u).resolve(strict=True)
        s=dev.stat()
        row,=json.loads(run('lsblk','-dJ','-o','TYPE,SERIAL,FSTYPE,UUID,MOUNTPOINTS',str(dev)))['blockdevices']
        need(stat.S_ISBLK(s.st_mode) and (row['type'],row['serial'],row['fstype'],row['uuid'])==('disk','HC'+p['id']+SUFFIX[key],'ext4',u) and not any(row['mountpoints']),'fresh exact disk')
        devices[key]=str(dev)
    need(len({os.stat(v).st_rdev for v in devices.values()})==4,'distinct block devices')
    return devices


def identify(path, uid):
    r,=json.loads(run('findmnt','-J','--mountpoint',str(path),'-o','TARGET,FSTYPE,FSROOT,UUID,OPTIONS'))['filesystems']
    need((r['target'],r['fstype'],r['fsroot'],r['uuid'])==(str(path),'ext4','/',uid),'exact mount root')
    raw=txt('stat','-c','%w','--',str(path))
    m=re.fullmatch(r'(.{19})\.([0-9]{9}) ([+-][0-9]{4})',raw)
    need(m is not None,'filesystem birthtime')
    stamp=dt.datetime.strptime(m[1]+' '+m[3],'%Y-%m-%d %H:%M:%S %z')
    ns=int(stamp.timestamp())*10**9+int(m[2]); inode=path.stat().st_ino
    need(inode>0 and ns>0,'filesystem root identity')
    return dict(filesystemUuid=uid,filesystemType='ext4',filesystemRoot='/',inode=str(inode),birthtimeNs=str(ns))


def mount_fresh(key, dev, uid):
    path=MOUNTS[key]
    path.parent.mkdir(mode=0o755,parents=True,exist_ok=True)
    need(path.parent.resolve()==path.parent and path.parent.stat().st_uid==0 and not os.path.lexists(path),'fresh canonical mountpoint')
    path.mkdir(mode=0o700)
    run('mount','-o','rw,nodev,nosuid',dev,str(path))
    identify(path,uid)
    need(list(path.iterdir())==[path/'lost+found'],'fresh ext4 content')
    lf=path/'lost+found'; s=lf.lstat()
    need(stat.S_ISDIR(s.st_mode) and s.st_uid==0 and not list(lf.iterdir()),'empty fixture lost+found')
    lf.rmdir()
    if key in ('oldsource','journal'): os.chown(path,1001,65533)
    path.chmod(0o700); syncdir(path)


def inventory(path):
    result={}
    for entry in path.iterdir():
        s=entry.lstat()
        need(re.fullmatch(r'[A-Za-z0-9_.-]{1,200}',entry.name) and stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_size<1024*1024,'flat small fixture inventory')
        result[entry.name]=sha(entry.read_bytes())
    return result


def worker(*args):
    return run(WORKER,*args,timeout=900).decode().strip()


def admission(p,channel,manifest,external):
    lines=worker('recovery-admission').splitlines()
    need(len(lines)==2 and lines[1]=='RECOVERY_IDENTITY_PREFLIGHT_PASS','signed runtime admission framing')
    row=json.loads(lines[0])
    # Match the stock worker serializer; this also rejects duplicate JSON keys.
    need(type(row) is dict and lines[0]==json.dumps(row,sort_keys=True)
         and set(row)=={'channel','manifest_sha256','ssd_mode','external_profile',
                       'deployment_commit','installed_commit','project'}
         and row['channel']==channel and row['manifest_sha256']==manifest and row['ssd_mode']=='on'
         and row['external_profile'] is external and row['deployment_commit']==row['installed_commit']==p['source']
         and type(row['project']) is str and re.fullmatch(r'[a-z0-9][a-z0-9_-]+',row['project']),
         'signed runtime admission identity')
    return row


def stop_project(project):
    docker=('docker','--config','/etc/homecloud/docker','--host','unix:///var/run/docker.sock')
    ids=txt(*docker,'ps','--all','--quiet','--no-trunc','--filter','label=com.docker.compose.project='+project).splitlines()
    need(ids and all(re.fullmatch(r'[0-9a-f]{64}',x) for x in ids),'project service IDs')
    services={}
    for r in json.loads(run(*docker,'inspect',*ids)):
        l=r['Config']['Labels']; k=l['com.docker.compose.service']
        need(l['com.docker.compose.project']==project and l['com.docker.compose.oneoff']=='False' and k not in services and r['Id'] in ids,'signed project service')
        services[k]=r['Id']
    need({'db','backend','frontend','ingress'}<=set(services)<= {'db','backend','frontend','ingress','preview-worker'},'expected service roles')
    for k in ('ingress','frontend','preview-worker','backend','db'):
        if k in services: run(*docker,'stop',services[k])
    need(not txt(*docker,'ps','--quiet','--filter','label=com.docker.compose.project='+project),'project stopped')


class Api:
    def __init__(self,p):
        self.host=p['host']+'.example.test'; self.token=None
        need({r[4][0] for r in socket.getaddrinfo(self.host,8443,socket.AF_INET)}=={'127.0.0.1'},'fixture API loopback')
        self.context=ssl.create_default_context(cafile=str(Path('/opt',p['host'],'.runtime/tls/current/fullchain.pem')))
    def call(self,method,path,body=None,*,guest=False,headers=None,raw=False,status=None):
        h=dict(headers or {})
        if not guest and self.token: h['Authorization']='Bearer '+self.token
        if isinstance(body,dict): h['Content-Type']='application/json'; body=enc(body)
        con=http.client.HTTPSConnection(self.host,8443,context=self.context,timeout=120)
        try:
            con.request(method,'/api/v1'+path,body=body,headers=h)
            r=con.getresponse(); data=r.read(1024*1024+1)
            need(len(data)<=1024*1024 and (r.status==status if status else r.status in (200,201)),'fixture HTTP '+method+' '+str(r.status))
            if raw: return data
            if status is not None: return None
            envelope=json.loads(data)
            need(type(envelope) is dict and envelope.get('success') is True and 'data' in envelope,'fixture API envelope')
            return envelope['data']
        finally: con.close()


def upload_internal(api, name, data):
    session=api.call('POST','/uploads/session',dict(filename=name,totalSize=len(data),chunkSize=len(data),
                                                   expectedSha256=sha(data)))
    sid=session['uploadId']
    need(session['totalChunks']==1 and str(uuid.UUID(sid))==sid,'fixture upload session')
    boundary='HC'+uuid.uuid4().hex
    multi=(f'--{boundary}\r\nContent-Disposition: form-data; name="chunkIndex"\r\n\r\n0\r\n'
           f'--{boundary}\r\nContent-Disposition: form-data; name="chunk"; filename="{name}"\r\n'
           'Content-Type: application/octet-stream\r\n\r\n').encode()+data+f'\r\n--{boundary}--\r\n'.encode()
    api.call('POST',f'/uploads/session/{sid}/chunk',multi,headers={'Content-Type':'multipart/form-data; boundary='+boundary})
    completed=api.call('POST',f'/uploads/session/{sid}/complete')
    fid=completed['id']
    need(type(fid) is int and fid>0 and api.call('GET',f'/files/{fid}/download',raw=True)==data,
         'internal synthetic file readback')
    return dict(id=fid,name=name,sha256=sha(data),size=len(data))


def provision_fresh_fixture_admin(api,p):
    # The first owner starts with zero quota. Use the same stock admin API
    # as the signed browser canary, only for this nonce-bound fresh account.
    need(type(p.get('id')) is str and re.fullmatch(r'[0-9a-f]{12}',p['id'])
         and p.get('host')=='hc-ui-update-'+p['id'],'fixture owner scope')
    email=p['host']+'@example.test'

    def owner(row):
        return (type(row) is dict and type(row.get('id')) is int
                and 0 < row['id'] < 2147483647 and row.get('email')==email
                and row.get('role')=='ADMIN' and row.get('isActive') is True)

    def quantity(value,expected):
        return type(value) in (int,str) and value in (expected,str(expected))

    fresh=api.call('GET','/users/me')
    need(owner(fresh) and type(fresh.get('capabilities')) is dict
         and fresh['capabilities'].get('manageUsers') is True
         and quantity(fresh.get('storageQuota'),0) and quantity(fresh.get('storageUsed'),0),
         'fresh fixture owner with zero quota and usage required')
    admin=fresh['id']
    updated=api.call('PATCH',f'/admin/users/{admin}',{'storageQuota':str(FIXTURE_QUOTA_BYTES)})
    need(owner(updated) and updated['id']==admin
         and quantity(updated.get('storageQuota'),FIXTURE_QUOTA_BYTES)
         and quantity(updated.get('storageUsed'),0)
         and all(type(updated.get(key)) is int and updated[key]==0 for key in ('fileCount','folderCount')),
         'fixture quota write receipt differs')
    return admin


def seed_api(p,pwd,progress):
    progress('CAPTURE_API_LOGIN')
    a=Api(p); a.token=a.call('POST','/auth/login',dict(email=p['host']+'@example.test',password=pwd))['accessToken']
    progress('CAPTURE_API_QUOTA')
    admin=provision_fresh_fixture_admin(a,p)
    data=b'internal replacement continuity '+p['id'].encode()+b'\n'
    progress('CAPTURE_API_INTERNAL')
    internal=upload_internal(a,'internal-canary.txt',data)
    progress('CAPTURE_API_LIBRARY')
    root='/external-libraries'; need(a.call('GET',root+'/admin')['sources']==[dict(key='archive',available=True,registered=False)],'enrolled source available')
    lib=a.call('POST',root+'/admin',dict(name='Fixture Archive',sourceKey='archive'))['id']
    need(a.call('POST',root+f'/admin/{lib}/scan')=={'indexed':True},'library index')
    entries=a.call('GET',root+f'/admin/{lib}/folders')['entries']; folder,=[e for e in entries if e['path']==[]]
    fidr=folder['id']; need(a.call('PUT',root+f'/admin/{lib}/folders/{fidr}/policy',dict(expectedIdentity=folder['identity'],readMode='all',readUsers=None,uploadUsers=[admin],publishUsers=[admin]))=={'saved':True},'guest grants')
    progress('CAPTURE_API_LINKS')
    def link():
        l=a.call('POST',root+f'/{lib}/folders/{fidr}/links',dict(read=True,deposit=True,days=2,password=None))
        m=re.fullmatch(r'/library-share/([0-9a-f]{64})',l['path']); need(m is not None,'guest token'); return l['id'],m[1]
    _,active=link(); rid,revoked=link(); need(a.call('DELETE',root+'/links/'+rid)=={'revoked':True},'guest revocation')
    progress('CAPTURE_API_GUEST_READ')
    guest='/external-library-guest/'; g=guest+active
    need(a.call('GET',g,guest=True)=={'read':True,'deposit':True},'active guest link')
    a.call('GET',guest+revoked,guest=True,status=404)
    old=MOUNTS['oldsource']; before=inventory(old)
    e,=[e for e in a.call('GET',g+'/entries',guest=True)['entries'] if e['name']=='initial.txt']
    need(sha(a.call('GET',g+'/files/'+e['id'],guest=True,raw=True))==before['initial.txt'],'guest original read')
    progress('CAPTURE_API_GUEST_DEPOSIT')
    req=str(uuid.uuid4()); payload=b'guest completed deposit '+p['id'].encode()+b'\n'
    need(a.call('POST',g+'/upload',payload,guest=True,headers={'Content-Type':'application/octet-stream','X-Upload-Request':req,'X-Upload-Name':'fixture-deposit.bin'})=={'received':True},'completed guest deposit')
    after=inventory(old); names=set(after)-set(before); need(len(names)==1 and all(after[k]==v for k,v in before.items()),'deposit file inventory')
    deposit,=names; need(after[deposit]==sha(payload),'deposit bytes')
    markers=inventory(MOUNTS['journal']); need(any(n.startswith('u-') for n in markers) and any(n.startswith('r-') for n in markers),'retained guest markers')
    return internal,after,markers,dict(format='homecloud-replacement-first-boot-secrets-v1',fixture_id=p['id'],admin_password=pwd,active_token=active,revoked_token=revoked,request_id=req,library_id=lib,folder_id=fidr,admin_id=admin,deposit_name=deposit)


def verify_same_source_restore(p, password, *, channel, manifest, app_generation, source_key,
                               previous_files, registry_markers, canary, secrets, progress):
    # Both original and separately approved offsite extents are still mounted.
    # The extra file is synthetic, intentionally newer than the app/byte cut.
    progress('CAPTURE_POST_BACKUP_FILES')
    source=MOUNTS['oldsource']; registry=MOUNTS['journal']
    new=source/'after-app-backup.txt'
    data=b'newer external bytes must not rewind\n'
    write(new,data)
    os.chown(new,1001,65533,follow_symlinks=False)
    syncdir(source)
    checked={**previous_files,new.name:sha(data)}
    api=Api(p)
    api.token=api.call('POST','/auth/login',dict(email=p['host']+'@example.test',password=password))['accessToken']
    later=upload_internal(api,'internal-after-app-backup.txt',b'post-backup synthetic app file\n')
    need(later['id']!=canary['id'],'app rollback proof must use a separate later file')
    captures=[
        ('CAPTURE_INSPECT','recovery-inspect','homecloud-ordinary-archive-inspection-v1',False),
        ('CAPTURE_VALIDATE','recovery-validate','homecloud-ordinary-archive-validation-v1',True),
    ]
    for stage, action, fmt, sql in captures:
        progress(stage)
        result=json.loads(worker(action,app_generation))
        need(result==dict(format=fmt,channel=channel,manifest_sha256=manifest,generation=app_generation,
                          sql_validated=sql,application_members=4,verified_sources=1),
             'ordinary encrypted application validation receipt')
    progress('CAPTURE_RESTORE')
    result=json.loads(worker('recovery-restore',app_generation,'--acknowledge-access-restore'))
    need(result==dict(format='homecloud-ordinary-archive-restore-v1',channel=channel,manifest_sha256=manifest,
                      generation=app_generation,restored=True,guest_registry_rewritten=False,
                      external_reindex_required=True,verified_sources=1),'ordinary same-source native restore')
    progress('CAPTURE_RESTORE_CONTINUITY')
    need(inventory(source)==checked and inventory(registry)==registry_markers,
         'same-source restore preserved newer bytes and independent guest registry')
    api=Api(p)
    api.token=api.call('POST','/auth/login',dict(email=p['host']+'@example.test',password=password))['accessToken']
    before=api.call('GET',f"/files/{canary['id']}/download",raw=True)
    need(len(before)==canary['size'] and sha(before)==canary['sha256'],'ordinary restore internal canary')
    api.call('GET',f"/files/{later['id']}",status=404)
    api.call('GET',f"/files/{later['id']}/download",status=404)
    active='/external-library-guest/'+secrets['active_token']
    revoked='/external-library-guest/'+secrets['revoked_token']
    api.call('GET',active,guest=True,status=404)
    api.call('GET',revoked,guest=True,status=404)
    # Only the disposable test-created extra is removed so subsequent old
    # device loss restores the intentionally selected original byte generation.
    info=new.lstat()
    need(stat.S_ISREG(info.st_mode) and info.st_nlink==1 and new.read_bytes()==data,
         'fixture newer file identity changed')
    new.unlink()
    syncdir(source)
    progress('CAPTURE_RESTORE_REINDEX')
    lib=secrets['library_id']
    root='/external-libraries'
    need(api.call('POST',root+f'/admin/{lib}/scan')=={'indexed':True},'ordinary restore fresh reindex')
    entry,=[e for e in api.call('GET',root+f'/admin/{lib}/folders')['entries'] if e['path']==[]]
    admin=secrets['admin_id']
    need(api.call('PUT',root+f"/admin/{lib}/folders/{entry['id']}/policy",
         dict(expectedIdentity=entry['identity'],readMode='all',readUsers=None,uploadUsers=[admin],
              publishUsers=[admin]))=={'saved':True},'ordinary restore explicit regrant')
    progress('CAPTURE_RESTORE_REPLAY')
    need(api.call('GET',active,guest=True)=={'read':True,'deposit':False},'restored link has native deposit hold')
    api.call('GET',revoked,guest=True,status=404)
    api.call('POST',active+'/upload',(source/secrets['deposit_name']).read_bytes(),guest=True,status=404,
             headers={'Content-Type':'application/octet-stream','X-Upload-Request':secrets['request_id'],
                      'X-Upload-Name':'fixture-deposit.bin'})
    need(inventory(source)==previous_files and inventory(registry)==registry_markers,
         'ordinary restore replay did not mutate the source or registry')


def prepare_first_boot(p, *, signed_channel, signed_manifest, admin_password, disk_uuids, progress, source_key='archive'):
    progress('CAPTURE_GUARD')
    devices=guard(p,disk_uuids,source_key)
    need(signed_channel in ('test','release') and re.fullmatch(HEX,signed_manifest),'signed manifest')
    progress('CAPTURE_INITIAL_ADMISSION')
    app=admission(p,signed_channel,signed_manifest,False); project=app['project']
    progress('CAPTURE_MOUNTS')
    for key,path in MOUNTS.items(): mount_fresh(key,devices[key],disk_uuids[key])
    old=MOUNTS['oldsource']; snapshot=MOUNTS['snapshot']; journal=MOUNTS['journal']; offsite=MOUNTS['offsite']
    progress('CAPTURE_SOURCE_PROFILE')
    seed=old/'initial.txt'; write(seed,b'external original fixture '+p['id'].encode()+b'\n'); os.chown(seed,1001,65533)
    source=dict(key=source_key,**identify(old,disk_uuids['oldsource'])); registry=identify(journal,disk_uuids['journal'])
    approved=enc(dict(version=1,sources=[source],writers=[source_key],guestRegistry=registry))+b'\n'
    pending=CFG/'external-libraries.pending.json'; write(pending,approved)
    progress('CAPTURE_ACTIVATE')
    stop_project(project)
    marker='EXTERNAL_LIBRARIES_TEST_COMPOSE_READY' if signed_channel=='test' else 'EXTERNAL_LIBRARIES_COMPOSE_READY'
    need(worker('activate-external-libraries'+('-test' if signed_channel=='test' else '')).splitlines()[-1]==marker,'signed external activation')
    progress('CAPTURE_PROFILE_READBACK')
    profile=CFG/'external-libraries.json'; overlay=CFG/'external-libraries.compose.json'
    need(private(profile)==private(pending)==approved,'exact published source profile')
    overlay_sha=sha(private(overlay)); pending.unlink(); syncdir(CFG)
    progress('CAPTURE_ENROLLED_ADMISSION')
    need(admission(p,signed_channel,signed_manifest,True)['project']==project,'activated signed admission')
    internal,files,markers,secrets=seed_api(p,admin_password,progress)
    progress('CAPTURE_SNAPSHOT')
    for name in files:
        dest=snapshot/name; write(dest,(old/name).read_bytes()); os.chown(dest,1001,65533)
    need(inventory(snapshot)==files and inventory(old)==files,'independent snapshot bytes')
    syncdir(snapshot); run('sync','-f',str(snapshot)); run('umount',str(snapshot)); run('blockdev','--setro',devices['snapshot'])
    run('mount','-o','ro,noload,nodev,nosuid',devices['snapshot'],str(snapshot))
    need(txt('blockdev','--getro',devices['snapshot'])=='1' and 'ro' in txt('findmnt','-n','-o','OPTIONS','-M',str(snapshot)).split(',') and inventory(snapshot)==files,'read-only snapshot')
    progress('CAPTURE_BACKUP_POLICY')
    authority=sha(enc(source)); extent=CFG/'recovery-extents'; mkdir_private(extent)
    write(extent/'archive.source.json',enc(dict(version=1,role='source',path=str(snapshot),source_key=source_key,source_authority=authority,identity=identify(snapshot,disk_uuids['snapshot'])))+b'\n')
    local=BASE/'recovery-local'; keys=BASE/'recovery-keys'; remote=offsite/'archives'
    for path in (local,keys,CFG/'recovery-verified',CFG/'recovery-verified/sources',CFG/'recovery-verified/sources/archive'): mkdir_private(path)
    prepare_source_archive_root(remote,source_key)
    identity=keys/'identity'; recipients=keys/'recipients'
    run('age-keygen','-o',str(identity)); private(identity); write(recipients,run('age-keygen','-y',str(identity)))
    policy=dict(BACKUP_PRODUCTION_DIR=local,BACKUP_OFFSITE_DIR=remote,BACKUP_OFFSITE_MOUNT=offsite,BACKUP_OFFSITE_FILESYSTEM_UUID=disk_uuids['offsite'],BACKUP_OFFSITE_CONFIRMED=1,BACKUP_WRITE_BARRIER_CONFIRMED=1,BACKUP_AGE_RECIPIENTS_FILE=recipients,BACKUP_AGE_IDENTITY_FILE=identity)
    write(CFG/'recovery-policy.env',''.join(f'{k}={v}\n' for k,v in policy.items()).encode())
    progress('CAPTURE_EXPORT_SOURCE')
    source_result=json.loads(worker('recovery-export-source',source_key)); gen=source_result['generation']; need(re.fullmatch(GEN,gen) and source_result==dict(format='homecloud-ordinary-source-export-v1',channel=signed_channel,manifest_sha256=signed_manifest,source_key=source_key,generation=gen,offsite_verified=True),'source export receipt')
    progress('CAPTURE_VERIFY_SOURCE')
    raw=private(CFG/'recovery-verified/sources/archive'/f'{gen}.json'); record=json.loads(raw); ref=record['ref']
    need(raw==enc(record)+b'\n' and record['format']=='homecloud-ordinary-source-verification-v1' and (record['channel'],record['project'],record['capture_manifest_sha256'])==(signed_channel,project,signed_manifest) and ref['source_key']==source_key and ref['source_authority']==authority and ref['generation']==gen,'verified source selection')
    cipher=remote/'external-v1/archive'/gen/'source.age'; need(cipher.stat().st_size==ref['size'] and sha(cipher.read_bytes())==ref['sha256'],'source cipher readback')
    write(CFG/'recovery-source-selection.json',enc(dict(format='homecloud-ordinary-source-selection-v1',channel=signed_channel,project=project,source_generations={source_key:gen}))+b'\n')
    progress('CAPTURE_BACKUP_APP')
    result=json.loads(worker('recovery-backup')); agen=result['generation']
    need(re.fullmatch(GEN,agen) and result==dict(format='homecloud-ordinary-archive-backup-v1',channel=signed_channel,manifest_sha256=signed_manifest,generation=agen,verified_sources=1,source_cut_verified=True,offsite_verified=True),'combined app backup receipt')
    progress('CAPTURE_VERIFY_BACKUP')
    araw=private(CFG/'recovery-verified'/f'{agen}.json'); ar=json.loads(araw); ac=remote/agen/'backup.age'
    need(araw==enc(ar)+b'\n' and ar['reference']['sources']==[ref] and ar['reference']['generation']==agen and ar['reference']['project']==project and ar['application_cipher']==dict(sha256=sha(ac.read_bytes()),size=ac.stat().st_size),'combined ciphertext readback')
    need(inventory(old)==files and inventory(journal)==markers,'retained bytes and registry after backup')
    verify_same_source_restore(p,admin_password,channel=signed_channel,manifest=signed_manifest,
                               app_generation=agen,source_key=source_key,previous_files=files,
                               registry_markers=markers,canary=internal,secrets=secrets,progress=progress)
    progress('CAPTURE_PERSIST')
    # Persist only retained disks. Original/snapshot are intentionally absent on the second boot.
    fstab=Path('/etc/fstab'); expected=fstab.read_bytes(); need(all(str(MOUNTS[k]).encode() not in expected for k in MOUNTS),'fixture fstab fresh')
    with fstab.open('ab') as stream:
        for k in ('journal','offsite'): stream.write(f'\nUUID={disk_uuids[k]} {MOUNTS[k]} ext4 defaults,nodev,nosuid 0 2\n'.encode())
        stream.flush(); os.fsync(stream.fileno())
    syncdir(fstab.parent)
    write(SECRETS,enc(secrets)+b'\n')
    row=dict(format='homecloud-replacement-first-boot-v1',fixture_id=p['id'],channel=signed_channel,manifest=signed_manifest,project=project,boot_id=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),generation=gen,app_generation=agen,source_key=source_key,old_uuid=disk_uuids['oldsource'],registry_uuid=disk_uuids['journal'],offsite_uuid=disk_uuids['offsite'],snapshot_uuid=disk_uuids['snapshot'],source_receipt_sha256=sha(raw),app_receipt_sha256=sha(araw),old_profile_sha256=sha(approved),old_overlay_sha256=overlay_sha,external_files=files,internal_canary=internal,registry_markers=markers)
    write(MARKER,enc(row)+b'\n'); return row
