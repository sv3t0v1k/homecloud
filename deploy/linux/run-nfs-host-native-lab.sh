#!/bin/bash
# ONLY disposable hc110-nfs-lab; synthetic private namespaces, no user exports.
set -euo pipefail
[[ $(hostname) == hc110-nfs-lab && $(uname -m) == x86_64 && $EUID = 0 ]] || exit 99
BASE=/var/tmp/hc110-nfs-host; SRC=$BASE/server; S=hc110-host-s; C=hc110-host-c
CONFIG=/etc/hc110-nfs-host-lab
[[ -f $BASE/preflight.py && ! -e $SRC && ! -e $CONFIG && ! -e /run/netns/$S && ! -e /run/netns/$C ]] || exit 99
if ss -lntup | grep -Eq ':(111|2049)[[:space:]]';then exit 97;fi
HOST_MNT=$(readlink /proc/self/ns/mnt)
mkdir -m0755 "$SRC" "$BASE/wrapper";mkdir -p "$BASE/wrapper/nas/export"
printf 'host lab synthetic marker' > "$SRC/.homecloud-nfs-source";printf abcdefgh > "$SRC/hello"
chmod 0444 "$SRC/.homecloud-nfs-source" "$SRC/hello";chmod 0755 "$SRC"
mkdir -m0700 "$CONFIG"
printf 'homecloud-nfs-probe-v1\n' > "$CONFIG/external-nfs-probe.lock";chmod 0600 "$CONFIG/external-nfs-probe.lock"
made_wrapper=0
if [[ ! -e /mnt/homecloud-external ]];then mkdir -m0755 /mnt/homecloud-external;made_wrapper=1;fi
[[ -d /mnt/homecloud-external && -z $(ls -A /mnt/homecloud-external) ]] || exit 99
cleanup(){
  set +e
  ip -n "$S" link set hcnh-s up 2>/dev/null
  for ns in "$C" "$S";do for pid in $(ip netns pids "$ns" 2>/dev/null);do kill -TERM "$pid" 2>/dev/null;done;done
  sleep 1
  for ns in "$C" "$S";do for pid in $(ip netns pids "$ns" 2>/dev/null);do kill -KILL "$pid" 2>/dev/null;done;ip netns del "$ns" 2>/dev/null;done
  if [[ $made_wrapper == 1 ]];then rmdir /mnt/homecloud-external 2>/dev/null;fi
  cp -p "$CONFIG"/*.json "$BASE/" 2>/dev/null
  rm -f "$CONFIG/external-nfs-probe.lock" "$CONFIG/external-libraries-nfs.pending.json"
  rmdir "$CONFIG" 2>/dev/null
  echo '=== HOME namespace listeners after cleanup ===';ss -lntup
}
trap cleanup EXIT
ip netns add "$S";ip netns add "$C";ip link add hcnh-s type veth peer name hcnh-c;ip link set hcnh-s netns "$S";ip link set hcnh-c netns "$C"
ip -n "$S" link set lo up;ip -n "$C" link set lo up;ip -n "$S" addr add 10.77.0.1/30 dev hcnh-s;ip -n "$C" addr add 10.77.0.2/30 dev hcnh-c;ip -n "$S" link set hcnh-s up;ip -n "$C" link set hcnh-c up
ip netns exec "$S" bash -s -- "$BASE" "$HOST_MNT" > "$BASE/server.log" 2>&1 <<'SERVER' &
set -euxo pipefail
BASE=$1;[[ $(readlink /proc/self/ns/mnt) != "$2" ]] || exit 99;mount --make-rprivate /
modprobe nfsd;mount -t nfsd nfsd /proc/fs/nfsd
rpcbind -f -w -h 10.77.0.1 > "$BASE/rpcbind.log" 2>&1 & rb=$!;sleep 1
rpc.mountd -F -N 3 > "$BASE/mountd.log" 2>&1 & md=$!
trap 'rpc.nfsd 0 || true;exportfs -u 10.77.0.2:"$BASE/server" || true;kill "$md" "$rb" 2>/dev/null || true' EXIT
exportfs -i -o ro,root_squash,sync,no_subtree_check,fsid=0 10.77.0.2:"$BASE/server"
rpc.nfsd -N 3 -U -H 10.77.0.1 -G 20 -L 10 2
: > "$BASE/server-ready";while sleep 2;do :;done
SERVER
for i in $(seq 1 30);do test ! -f "$BASE/server-ready" || break;sleep 1;done
if [[ ! -f $BASE/server-ready ]];then cat "$BASE/server.log";exit 1;fi
if ss -lntup | grep -Eq ':(111|2049)[[:space:]]';then exit 97;fi
ip netns exec "$C" bash -s -- "$BASE" "$HOST_MNT" "$CONFIG" <<'CLIENT'
set -euxo pipefail
BASE=$1;[[ $(readlink /proc/self/ns/mnt) != "$2" ]] || exit 99;mount --make-rprivate /
CONFIG=$3;mount --bind "$BASE/wrapper" /mnt/homecloud-external
MNT=/mnt/homecloud-external/nas/export
trap 'ip -n hc110-host-s link set hcnh-s up || true;umount "$MNT" 2>/dev/null || true;umount /mnt/homecloud-external 2>/dev/null || true' EXIT
OPTS=ro,hard,vers=4.2,proto=tcp,sec=sys,lookupcache=none,nosuid,nodev,noexec,timeo=10,retrans=2
timeout 20 mount -t nfs -o "$OPTS" 10.77.0.1:/ "$MNT"
findmnt -rn -o SOURCE,FSTYPE,OPTIONS "$MNT"
[[ $(timeout 35 cat "$MNT/hello") == abcdefgh ]]
python3 -B - "$BASE" "$CONFIG" <<'PY'
import importlib.util,sys,pathlib,hashlib,json,time,subprocess
base,config=map(pathlib.Path,sys.argv[1:])
spec=importlib.util.spec_from_file_location('preflight',base/'preflight.py');p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
pending=config/'external-libraries-nfs.pending.json';local=config/'external-libraries.json'
digest=hashlib.sha256(b'host lab synthetic marker').hexdigest()
source={'version':2,'kind':'nfs4-readonly','key':'nas','server':'10.77.0.1','exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys','rootHandleSha256':'0'*64,'markerSha256':digest}
def write():
    pending.write_text(json.dumps({'version':2,'sources':[source]},separators=(',',':'),sort_keys=True));pending.chmod(0o600)
write()
assert p._ext_nfs_mount(pathlib.Path('/mnt/homecloud-external/nas'),source,p._ext_mountinfo())
try:p.qualify_external_sources(local,pending,enrollment=True);raise AssertionError('zero digest accepted')
except ValueError:pass
source['rootHandleSha256']=p.observe_nfs_source(pending,'nas')
assert source['rootHandleSha256']!='0'*64;write()
plan=p.qualify_external_sources(local,pending,enrollment=True)
assert p.qualify_external_sources(local,pending)==plan
print('NFS_HOST_NATIVE_ENROLLMENT_PASS',flush=True)
link=['ip','-n','hc110-host-s','link','set','hcnh-s']
try:
    subprocess.run(link+['down'],check=True)
    start=time.monotonic();assert p.qualify_external_sources(local,pending)==plan
    elapsed=time.monotonic()-start;assert elapsed<2
    print('NFS_HOST_OFFLINE_QUALIFICATION_PASS',round(elapsed*1000),flush=True)
    start=time.monotonic()
    try:p.qualify_external_sources(local,pending,enrollment=True);raise AssertionError('physical proof unexpectedly completed')
    except ValueError as e:assert 'deadline' in str(e),str(e)
    elapsed=time.monotonic()-start;assert 2.8<elapsed<4
    print('NFS_HOST_HARD_OUTAGE_DEADLINE_PASS',round(elapsed*1000),flush=True)
finally:subprocess.run(link+['up'],check=True)
for attempt in range(20):
    try:
        assert p.qualify_external_sources(local,pending,enrollment=True)==plan;break
    except ValueError:
        time.sleep(1)
else:raise AssertionError('returning NFS could not be qualified')
print('NFS_HOST_NATIVE_RECONNECT_PASS',flush=True)
subprocess.run(['umount','/mnt/homecloud-external/nas/export'],check=True,timeout=10)
assert p.qualify_external_sources(local,pending)==plan
try:p.qualify_external_sources(local,pending,enrollment=True);raise AssertionError('underlay accepted')
except ValueError:pass
print('NFS_HOST_OFFLINE_UNMOUNT_UNDERLAY_DENIED',flush=True)
PY
CLIENT
echo NFS_HOST_NATIVE_LAB_PASS
