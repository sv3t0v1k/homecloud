#!/usr/bin/env python3
"""Initial boot of the closed native replacement qualification."""
import importlib.util
import json
import os
from pathlib import Path
import runpy
import socket
import stat
import sys

HERE=Path(__file__).resolve().parent
pname=Path('/etc/hc-fixture.json')
diskname=Path('/etc/hc-replacement-disks.json')
targetpath=Path('/etc/hc-replacement-pin.json')
stage='GUARD'


def load_local(path):
    item=importlib.util.spec_from_file_location(path.stem,path)
    module=importlib.util.module_from_spec(item)
    item.loader.exec_module(module)
    return module


def main():
    global stage
    fixture=runpy.run_path(str(HERE/'replacement-fixture.py'))
    guest=load_local(HERE/'guest.py')
    need=fixture['need']
    read=fixture['_root_file']
    decode=fixture['_closed_json']
    p=decode(read(pname,0o600,16384))
    target=decode(read(targetpath,0o600,16384))
    disks=decode(read(diskname,0o600,16384))
    guest.assert_vm(p,guest.txt('systemd-detect-virt','--vm'),socket.gethostname(),
                    Path('/sys/class/dmi/id/product_serial').read_text().strip())
    need(os.geteuid()==0 and stat.S_ISCHR(Path(guest.REPORT).stat().st_mode)
         and all(not os.path.lexists(path) for path in ('/etc/homecloud','/var/lib/homecloud-update',
                 '/opt/'+p['host'],'/etc/hc-fixture-replacement-first-boot.json')), 'expected fresh isolated KVM')
    need(set(disks)==set(fixture['ROLES']) and len(set(disks.values()))==6
         and not set(disks.values()).intersection(p['disks'].values()),'fixture disk identities overlap')
    os.umask(0o022)
    guest.BASE.mkdir(mode=0o755)
    guest.TOOL.mkdir(mode=0o755)
    guest.cmd('mount','-t','iso9660','-o','ro,nosuid,nodev,noexec','LABEL=HCUITOOLS',str(guest.TOOL))
    for name in ('bootstrap.py','release-catalog.py'):
        import hashlib
        need(hashlib.sha256((guest.TOOL/name).read_bytes()).hexdigest()==guest.PIN[name],
             'pinned stock bootstrap media differs')
    stage='TRACE_CAPABILITY'
    guest.cmd('/usr/bin/strace','-qq','-e','trace=renameat2','-e','inject=renameat2:delay_exit=15s:when=1',
              '-o','/dev/null','--','/usr/bin/true')
    stage='INSTALL'
    guest.cmd('systemctl','start','docker')
    need(not guest.txt('docker','--host','unix:///var/run/docker.sock','ps','-aq'),'existing guest containers')
    guest.select_install_compose(p)
    for role in ('db','storage','upload'):
        guest.mount_private_disk(p,role)
    guest.configure_fixture_origin(p)
    ident,password=guest.install_source(p,target['manifest'],replacement_pin=target)
    stage='NATIVE_MOVE_SMOKE'
    native_move=runpy.run_path(str(HERE/'test-external-replacement-native-move.py'))
    native_move['verify_native_move_namespace'](Path('/opt')/p['host']/'repo/deploy/linux/preflight.py')
    fstab=Path('/etc/fstab')
    old=read(fstab,0o644,65536)
    lines=old.decode('utf-8').splitlines()
    for role in ('db','storage','upload'):
        point=guest.mountpoint(role)
        spec='UUID='+p['disks'][role]
        selected=[line.split() for line in lines if line and not line.startswith('#')
                  and (spec in line.split() or point in line.split())]
        need(not selected or selected==[[spec,point,'ext4','rw,nosuid,nodev','0','2']],
             'competing disposable primary storage mount')
        if not selected:
            lines.append(f'{spec} {point} ext4 rw,nosuid,nodev 0 2')
    with os.fdopen(os.open(fstab,os.O_NOFOLLOW|os.O_RDWR|os.O_CLOEXEC),'r+b') as out:
        need(out.read(65537)==old,'disposable fstab changed before persistence')
        out.seek(0)
        out.write(('\n'.join(lines)+'\n').encode())
        out.truncate()
        out.flush()
        os.fsync(out.fileno())
    stage='CAPTURE'
    capture=load_local(HERE/'replacement-first-boot.py')
    def capture_progress(value):
        global stage
        need(value in fixture['CAPTURE_STAGES'], 'unknown fixed capture stage')
        stage=value
    receipt=capture.prepare_first_boot(p,signed_channel=target['channel'],signed_manifest=ident,admin_password=password,
               disk_uuids={k:disks[k] for k in ('oldsource','snapshot','journal','offsite')},progress=capture_progress)
    capture_progress('CAPTURE_RECEIPT')
    need(receipt.get('manifest')==ident and receipt.get('fixture_id')==p['id'],'signed capture proof differs')
    stage='NEXT_BOOT'
    service=Path('/etc/systemd/system/hc-replacement-fixture.service')
    fd=os.open(service,os.O_EXCL|os.O_CREAT|os.O_NOFOLLOW|os.O_WRONLY|os.O_CLOEXEC,0o644)
    with os.fdopen(fd,'w') as stream:
        stream.write(fixture['SECOND_BOOT_UNIT'])
        stream.flush()
        os.fsync(stream.fileno())
    guest.cmd('systemctl','enable',service.name)
    guest.emit('CAPTURE_VERIFIED',fixture_id=p['id'],manifest_sha256=ident,channel=target['channel'],
               same_source_restore=True,native_move_smoke=True)


if __name__=='__main__':
    try:
        main()
    except Exception:
        try:
            with open('/dev/virtio-ports/hc.status','w') as port:
                print(json.dumps({'phase':'STOP','stage':stage}),file=port,flush=True)
        finally:
            sys.exit(1)
