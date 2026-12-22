#!/usr/bin/env python3
"""Post-cutover signed disposable KVM API witness; no real host entry point."""
import json
import os
from pathlib import Path
import re
import runpy
import socket
import uuid
from types import SimpleNamespace

# Shared fixture-only TLS transport, bounded file checks, canonical state reader.
F = SimpleNamespace(**runpy.run_path(str(Path(__file__).with_name('replacement-first-boot.py'))))


def need(ok, stage):
    F.need(ok, 'post-cutover '+stage)


def verify_replacement_api(p, *, first_boot, expected_new_uuid, source_key='archive'):
    """Only called after the independent signed replacement completion/mount proof.

    This witness uses an explicit fresh administrative grant on the new physical
    source. It never equates an old-token replay refusal with same-source
    idempotency, and never creates another deposit on the replacement.
    """
    need(os.geteuid()==0 and os.uname().sysname=='Linux' and p['ssd'] is True
         and source_key=='archive' and re.fullmatch(r'[0-9a-f]{12}',p['id'])
         and p['host']=='hc-ui-update-'+p['id'] and socket.gethostname()==p['host']
         and Path('/proc/sys/kernel/hostname').read_text().strip()==p['host']
         and Path('/sys/class/dmi/id/product_serial').read_text().strip()=='hc-'+p['id']
         and F.txt('systemd-detect-virt','--vm') in ('kvm','qemu')
         and Path('/proc/1/comm').read_text().strip()=='systemd','disposable guest')
    need(json.loads(F.private(Path('/etc/hc-fixture.json')))==p,'fixture plan')
    raw=F.private(F.MARKER)
    need(raw==F.enc(first_boot)+b'\n' and first_boot['fixture_id']==p['id']
         and first_boot['source_key']==source_key
         and first_boot['boot_id']!=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),'previous boot receipt')
    need(type(expected_new_uuid) is str and str(uuid.UUID(expected_new_uuid))==expected_new_uuid
         and expected_new_uuid not in {first_boot[k] for k in ('old_uuid','registry_uuid','offsite_uuid','snapshot_uuid')} ,'replacement disk identity')
    disks=json.loads(F.private(Path('/etc/hc-replacement-disks.json')))
    need(expected_new_uuid == disks.get('newsource'),'replacement disk approval')
    secret_raw=F.private(F.SECRETS); s=json.loads(secret_raw)
    need(secret_raw==F.enc(s)+b'\n' and set(s)=={'format','fixture_id','admin_password','active_token','revoked_token','request_id','library_id','folder_id','admin_id','deposit_name'}
         and s['format']=='homecloud-replacement-first-boot-secrets-v1' and s['fixture_id']==p['id']
         and type(s['admin_password']) is str and len(s['admin_password'])<=128
         and all(type(s[k]) is str and re.fullmatch(F.HEX,s[k]) for k in ('active_token','revoked_token','folder_id'))
         and s['active_token']!=s['revoked_token']
         and str(uuid.UUID(s['library_id']))==s['library_id'] and str(uuid.UUID(s['request_id']))==s['request_id']
         and type(s['admin_id']) is int and s['admin_id']>0
         and s['deposit_name'] in first_boot['external_files'],'private seed state')
    root=F.MOUNTS['oldsource']; registry=F.MOUNTS['journal']
    expected_files=first_boot['external_files']; prior_markers=first_boot['registry_markers']
    pin=F.identify(root,expected_new_uuid); reg_pin=F.identify(registry,first_boot['registry_uuid'])
    old_active=F.sha(s['active_token'].encode()); old_revoked=F.sha(s['revoked_token'].encode())
    reserved='u-'+old_active+'-'+s['request_id']
    need({'i-'+old_active,'i-'+old_revoked,'r-'+old_revoked,reserved}<=set(prior_markers),'specific independent guest ledger witnesses')
    before=F.inventory(registry)
    def unchanged():
        need(F.identify(root,expected_new_uuid)==pin and F.identify(registry,first_boot['registry_uuid'])==reg_pin
             and F.inventory(root)==expected_files,'verified replacement and registry mounts/bytes')
        observed=F.inventory(registry)
        need(all(observed.get(k)==v for k,v in before.items()) and all(observed.get(k)==v for k,v in prior_markers.items()),'prior guest ledger hashes')
        return observed
    unchanged()
    runtime=F.admission(p,first_boot['channel'],first_boot['manifest'],True)
    need(runtime['project']==first_boot['project'],'current signed installation')
    a=F.Api(p)
    a.token=a.call('POST','/auth/login',dict(email=p['host']+'@example.test',password=s['admin_password']))['accessToken']
    owner=a.call('GET','/users/me')
    need(owner['id']==s['admin_id'] and owner['role']=='ADMIN' and owner['isActive'] is True and owner['capabilities']['manageUsers'] is True,'original administrator')
    canary=first_boot['internal_canary']; fid=canary['id']
    need(type(fid) is int and fid>0,'internal file ID')
    meta=a.call('GET',f'/files/{fid}')
    need(meta['id']==fid and meta['name']==canary['name'] and int(meta['size'])==canary['size'] and meta['isDeleted'] is False,'internal canary metadata')
    bytes_read=a.call('GET',f'/files/{fid}/download',raw=True)
    need(len(bytes_read)==canary['size'] and F.sha(bytes_read)==canary['sha256'],'internal canary byte continuity')
    guest='/external-library-guest/'
    for t in (s['active_token'],s['revoked_token']):
        a.call('GET',guest+t,guest=True,status=404)
        a.call('GET',guest+t+'/entries',guest=True,status=404)
    # The *old* link and its exact previous request are denied. On a new
    # physical identity, an independently granted new link is NOT that replay.
    data=(root/s['deposit_name']).read_bytes()
    need(F.sha(data)==expected_files[s['deposit_name']],'prior guest deposit bytes')
    a.call('POST',guest+s['active_token']+'/upload',data,guest=True,status=404,
           headers={'Content-Type':'application/octet-stream','X-Upload-Request':s['request_id'],'X-Upload-Name':'fixture-deposit.bin'})
    need(unchanged()==before,'denied replay left ledger and replacement bytes alone')
    ext='/external-libraries'
    old_lib=s['library_id']; state=a.call('GET',ext+'/admin')
    need(state=={'sources':[dict(key=source_key,available=True,registered=False)],'libraries':[]},'old catalog is not adopted')
    need(a.call('GET',ext)==[],'old ACL absent from account navigation')
    a.call('GET',ext+f'/{old_lib}/entries',status=404)
    # Separate explicit fresh enroll/index; no implicit inherited grant.
    new_lib=a.call('POST',ext+'/admin',dict(name='Recovered Fixture Archive',sourceKey=source_key))['id']
    need(str(uuid.UUID(new_lib))==new_lib and new_lib!=old_lib,'fresh library identity')
    need(a.call('POST',ext+f'/admin/{new_lib}/scan')=={'indexed':True},'fresh explicit reindex')
    entries=a.call('GET',ext+f'/admin/{new_lib}/folders')['entries']; folder,=[e for e in entries if e['path']==[]]
    need(all(folder.get(k) is None for k in ('readMode','readUsers','uploadUsers','publishUsers')) and folder['replaced'] is False,'new root inherits no old grants')
    need(a.call('GET',ext)==[],'no navigation before explicit fresh grant')
    fkey=folder['id']; need(re.fullmatch(F.HEX,fkey),'fresh folder key')
    a.call('POST',ext+f'/{new_lib}/folders/{fkey}/links',dict(read=True,deposit=False,days=2,password=None),status=404)
    need(a.call('PUT',ext+f'/admin/{new_lib}/folders/{fkey}/policy',dict(expectedIdentity=folder['identity'],readMode='all',readUsers=None,uploadUsers=None,publishUsers=[s['admin_id']]))=={'saved':True},'explicit fresh read/publish grant')
    need(a.call('GET',ext)==[dict(id=new_lib,name='Recovered Fixture Archive',available=True)],'fresh account navigation')
    g=a.call('POST',ext+f'/{new_lib}/folders/{fkey}/links',dict(read=True,deposit=False,days=2,password=None))
    match=re.fullmatch(r'/library-share/([0-9a-f]{64})',g['path']); need(match is not None,'fresh link')
    token=match[1]; need(token not in (s['active_token'],s['revoked_token']),'distinct fresh link')
    path=guest+token
    need(a.call('GET',path,guest=True)=={'read':True,'deposit':False},'new grant works')
    listing=a.call('GET',path+'/entries',guest=True); by_name={e['name']:e for e in listing['entries']}
    need(len(by_name)==len(listing['entries']) and set(by_name)==set(expected_files) and listing['nextOffset'] is None,'fresh link lists exact external files')
    for name,e in by_name.items():
        need(e['kind']=='file' and re.fullmatch(F.HEX,e['id']),'fresh file entry')
        need(F.sha(a.call('GET',path+'/files/'+e['id'],guest=True,raw=True))==expected_files[name],'fresh read link byte continuity')
    after=unchanged()
    need(set(after)-set(before)=={'i-'+F.sha(token.encode())},'only explicitly issued fresh link changed registry')
    for t in (s['active_token'],s['revoked_token']): a.call('GET',guest+t,guest=True,status=404)
    need(unchanged()==after and F.admission(p,first_boot['channel'],first_boot['manifest'],True)==runtime,'final signed runtime and registry')
    return dict(internal_canary_verified=True,old_active_revoked=True,old_revoked_still_denied=True,old_acl_inaccessible=True,old_deposit_replay_denied=True,prior_deposit_registry_preserved=True,fresh_reindex_and_grant_verified=True,fresh_guest_file_count=len(by_name),prior_registry_markers=len(prior_markers))
