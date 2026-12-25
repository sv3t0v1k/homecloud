#!/bin/bash
# Synthetic disposable only. Do not mount or inspect any real NAS.
set -euo pipefail
[[ $(hostname) == hc110-nfs-lab && $(uname -m) == x86_64 && $EUID == 0 ]] || exit 99
BASE=/var/tmp/hc110-nfs-append-host
[[ $(realpath "$(dirname "$0")") == "$BASE" && -f $BASE/preflight.py && ! -e $BASE/server ]] || exit 99
S=hc110-ah-s;C=hc110-ah-c;HOST_MNT=$(readlink /proc/self/ns/mnt)
RW=/mnt/homecloud-external-rw;RO=/mnt/homecloud-external-append-read;IPC=/run/homecloud-nfs-append
CONF=/etc/homecloud-nfs-append-lab
for p in "$RW" "$RO" "$IPC" "$CONF" /run/netns/$S /run/netns/$C;do [[ ! -e $p ]] || exit 99;done
if ss -lntup|grep -Eq ':(111|2049)[[:space:]]';then exit 97;fi
mkdir -p "$BASE/server/.homecloud-nfs-staging" "$BASE/server/Входящие" "$BASE/rw-wrapper/nas/export" "$BASE/ro-wrapper/nas/export"
chmod 755 "$BASE" "$BASE/server" "$BASE/server/Входящие" "$BASE/rw-wrapper" "$BASE/rw-wrapper/nas" "$BASE/rw-wrapper/nas/export" "$BASE/ro-wrapper" "$BASE/ro-wrapper/nas" "$BASE/ro-wrapper/nas/export"
chown 1001:65533 "$BASE/server/.homecloud-nfs-staging" "$BASE/server/Входящие"
chmod 700 "$BASE/server/.homecloud-nfs-staging"
printf 'hc110 host append marker' > "$BASE/server/.homecloud-nfs-source"
printf 'untouched' > "$BASE/server/Входящие/existing.bin"
chmod 444 "$BASE/server/.homecloud-nfs-source" "$BASE/server/Входящие/existing.bin"
printf 'local underlay' > "$BASE/rw-wrapper/nas/export/underlay"
mkdir -m755 "$RW" "$RO" "$IPC" "$CONF";mkdir -m700 "$IPC/transport";chown 1001:65533 "$IPC/transport"
printf 'homecloud-nfs-probe-v1\n' > "$CONF/external-nfs-probe.lock";chmod 600 "$CONF/external-nfs-probe.lock"
cleanup(){
  local status=$?
  trap - EXIT;set +e
  ip -n "$S" link set hcah-s up 2>/dev/null
  for ns in "$C" "$S";do for pid in $(ip netns pids "$ns" 2>/dev/null);do kill -TERM "$pid" 2>/dev/null;done;done
  sleep 1
  for ns in "$C" "$S";do
    for pid in $(ip netns pids "$ns" 2>/dev/null);do kill -KILL "$pid" 2>/dev/null;done
    ip netns del "$ns" 2>/dev/null
  done
  # Only predefined synthetic local files; preserve copies in BASE.
  for f in external-nfs-probe.lock external-libraries-nfs-append.pending.json external-libraries-nfs-append.json;do
    if [[ -f $CONF/$f ]];then cp "$CONF/$f" "$BASE/$f.receipt";rm "$CONF/$f";fi
  done
  rmdir "$CONF" "$IPC/transport" "$IPC" "$RO" "$RW"
  for p in "$RW" "$RO" "$IPC" "$CONF" /run/netns/$S /run/netns/$C;do if [[ -e $p ]];then status=97;fi;done
  if ss -lntup|grep -Eq ':(111|2049)[[:space:]]';then status=97;fi
  ss -lntup
  if ((status==0)) && [[ -f $BASE/qualified-pass ]];then
    echo NFS_APPEND_HOST_NATIVE_LAB_PASS
    echo NFS_APPEND_HOST_NATIVE_CLEANUP_CONFIRMED
  else ((status!=0)) || status=98
  fi
  exit "$status"
}
trap cleanup EXIT
ip netns add "$S";ip netns add "$C"
ip link add hcah-s type veth peer name hcah-c;ip link set hcah-s netns "$S";ip link set hcah-c netns "$C"
ip -n "$S" link set lo up;ip -n "$C" link set lo up
ip -n "$S" addr add 10.77.0.1/30 dev hcah-s;ip -n "$C" addr add 10.77.0.2/30 dev hcah-c
ip -n "$S" link set hcah-s up;ip -n "$C" link set hcah-c up
ip netns exec "$S" bash -s -- "$BASE" "$HOST_MNT" > "$BASE/server.log" 2>&1 <<'SERVER' &
set -euo pipefail
BASE=$1;[[ $(readlink /proc/self/ns/mnt) != "$2" ]] || exit 99;mount --make-rprivate /
modprobe nfsd;mount -t nfsd nfsd /proc/fs/nfsd
rpcbind -f -w -h 10.77.0.1 > "$BASE/rpcbind.log" 2>&1 & rb=$!;sleep 1
rpc.mountd -F -N 3 > "$BASE/mountd.log" 2>&1 & md=$!
trap 'rpc.nfsd 0 || true;exportfs -u 10.77.0.2:"$BASE/server" || true;kill "$md" "$rb" 2>/dev/null || true' EXIT
exportfs -i -o rw,root_squash,sync,no_subtree_check,fsid=0 10.77.0.2:"$BASE/server"
exportfs -v > "$BASE/export-options";grep -Eq '[(,]sync[,)]' "$BASE/export-options";grep -Eq '[(,]root_squash[,)]' "$BASE/export-options"
rpc.nfsd -N 3 -U -H 10.77.0.1 -G 20 -L 10 2
: > "$BASE/server-ready";while sleep 2;do :;done
SERVER
for i in $(seq 1 30);do [[ ! -f $BASE/server-ready ]] || break;sleep 1;done
[[ -f $BASE/server-ready ]] || { cat "$BASE/server.log";exit 1; }
cat "$BASE/export-options"
if ss -lntup|grep -Eq ':(111|2049)[[:space:]]';then exit 97;fi
ip netns exec "$C" bash -s -- "$BASE" "$HOST_MNT" "$RW" "$RO" "$CONF" <<'CLIENT'
set -euo pipefail
BASE=$1;[[ $(readlink /proc/self/ns/mnt) != "$2" ]] || exit 99;mount --make-rprivate /
RW=$3;RO=$4;CONF=$5;W=$RW/nas/export;R=$RO/nas/export
clean(){
  set +e
  ip -n hc110-ah-s link set hcah-s up
  umount "$R" 2>/dev/null;umount "$W" 2>/dev/null
  umount "$RO" 2>/dev/null;umount "$RW" 2>/dev/null
}
trap clean EXIT
mount --bind "$BASE/rw-wrapper" "$RW";mount --bind "$BASE/ro-wrapper" "$RO"
OPTS=rw,hard,vers=4.2,proto=tcp,sec=sys,lookupcache=none,nosuid,nodev,noexec,timeo=10,retrans=2
timeout 35 mount -t nfs -o "$OPTS" 10.77.0.1:/ "$W"
mount --bind "$W" "$R"
mount -o remount,bind,ro,nosuid,nodev,noexec "$R"
findmnt -rn -o SOURCE,FSTYPE,OPTIONS "$W";findmnt -rn -o SOURCE,FSTYPE,OPTIONS "$R"
timeout 35 cat "$W/.homecloud-nfs-source" >/dev/null
USER=(setpriv --no-new-privs --reuid=1001 --regid=65533 --clear-groups --inh-caps=-all --ambient-caps=-all --bounding-set=-all)
if "${USER[@]}" touch "$R/.homecloud-nfs-staging/forbidden";then echo 'RO VFS projection incorrectly writable';exit 97;fi
echo 'PASS actual readonly projection denies service UID write'
# Read-only synthetic observation of real opaque handles. Not a product
# enrollment API, never constructs approvals without exact local fixture.
python3 -B - "$BASE" "$CONF" <<'PY'
import hashlib,json,os,runpy,subprocess,sys
from pathlib import Path
base,conf=map(Path,sys.argv[1:])
p=runpy.run_path(str(base/'preflight.py'))
source={'version':3,'kind':'nfs4-appendonly','key':'nas','server':'10.77.0.1','exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys',
        'rootHandleSha256':'1'*64,'markerHandleSha256':'2'*64,'markerSha256':hashlib.sha256(b'hc110 host append marker').hexdigest(),
        'stagingHandleSha256':'4'*64,'uploadDirectory':'Входящие','uploadHandleSha256':'5'*64}
pair=p['_ext_append_mount_pair'](source,Path('/proc/self/mountinfo').read_text())
common=p['_EXT_APPEND_PROBE_PROGRAM'].rsplit('try:append_main()',1)[0]
observation=common+r'''
check_privilege()
req=json.loads(sys.argv[1]);source=req['source'];expected=req['pair']['writer']
wrapper=wrapper_fd('/mnt/homecloud-external-rw/nas')
with contextlib.ExitStack() as stack:
    stack.callback(os.close,wrapper)
    def own(fd):stack.callback(os.close,fd);return fd
    root=own(safe_open(wrapper,'export',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC,SAFE))
    result={'rootHandleSha256':append_snapshot(root,'directory',expected,False)[0]}
    for field,name,kind in (('markerHandleSha256','.homecloud-nfs-source','file'),
                           ('stagingHandleSha256','.homecloud-nfs-staging','directory'),
                           ('uploadHandleSha256',source['uploadDirectory'],'directory')):
        fd=own(safe_open(root,name,os.O_PATH|os.O_CLOEXEC,SAFE|NO_XDEV))
        result[field]=append_snapshot(fd,kind,expected,False)[0]
    print(json.dumps(result,sort_keys=True))
'''
result=subprocess.run(['/usr/bin/setpriv','--no-new-privs','--reuid=1001','--regid=65533','--clear-groups',
    '--inh-caps=-all','--ambient-caps=-all','--bounding-set=-all','/usr/bin/python3','-I','-S','-B','-c',observation,
    json.dumps({'source':source,'pair':pair},ensure_ascii=True)],capture_output=True,check=True,timeout=10)
source.update(json.loads(result.stdout))
raw=json.dumps({'version':3,'serverDurability':'operator-confirmed-sync','exportIsolation':'operator-confirmed-no-alias','sources':[source]},separators=(',',':'),sort_keys=True,ensure_ascii=True).encode()
pending=conf/'external-libraries-nfs-append.pending.json'
fd=os.open(pending,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
with os.fdopen(fd,'wb') as f:f.write(raw);f.flush();os.fsync(f.fileno())
local=conf/'external-libraries.json';nfs=conf/'external-libraries-nfs.json'
plan=p['qualify_external_append_sources'](local,nfs,pending,enrollment=True)
assert plan['services']['nfs-append-writer']['volumes'][0]['read_only'] is False
assert plan['services']['backend']['volumes'][0]['read_only'] is True
assert not list((base/'server/.homecloud-nfs-staging').iterdir())
assert (base/'server/Входящие/existing.bin').read_text()=='untouched'
print('PASS actual physical FH/marker/UID pair, private O_EXCL LINK/no-replace capability+fsync; no scratch/final changes')
active=conf/'external-libraries-nfs-append.json';fd=os.open(active,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
with os.fdopen(fd,'wb') as f:f.write(raw);f.flush();os.fsync(f.fileno())
(base/'plan.json').write_text(json.dumps(plan,sort_keys=True,separators=(',',':')))
print('PASS canonical plan',p['_ext_append_identity'](source))
PY
# Avoid scoring network reconnect timeout as ordinary planning delay; no
# NFS syscalls allowed here. Link restored independently.
ip -n hc110-ah-s link set hcah-s down
(sleep 5;ip -n hc110-ah-s link set hcah-s up) & restore=$!
timeout 8 python3 -B - "$BASE" "$CONF" <<'PY'
import json,runpy,sys,time
from pathlib import Path
base,conf=map(Path,sys.argv[1:]);p=runpy.run_path(str(base/'preflight.py'));start=time.monotonic()
plan=p['qualify_external_append_sources'](conf/'external-libraries.json',conf/'external-libraries-nfs.json',conf/'external-libraries-nfs-append.json')
assert plan==json.loads((base/'plan.json').read_text())
print('PASS live hard outage ordinary plan unchanged in %.3fs (local wrapper only)'%(time.monotonic()-start))
PY
wait "$restore"
umount "$R";umount "$W"
python3 -B - "$BASE" "$CONF" <<'PY'
import json,runpy,sys
from pathlib import Path
base,conf=map(Path,sys.argv[1:]);p=runpy.run_path(str(base/'preflight.py'))
plan=p['qualify_external_append_sources'](conf/'external-libraries.json',conf/'external-libraries-nfs.json',conf/'external-libraries-nfs-append.json')
assert plan==json.loads((base/'plan.json').read_text())
assert not list((base/'server/.homecloud-nfs-staging').iterdir())
assert list((base/'server/Входящие').iterdir())==[base/'server/Входящие/existing.bin']
assert (base/'server/Входящие/existing.bin').read_bytes()==b'untouched'
print('PASS both exports absent, deterministic signed authority; server-local stage empty and sentinel unchanged')
PY
umount "$RO";umount "$RW";trap - EXIT
: > "$BASE/qualified-pass"
CLIENT
