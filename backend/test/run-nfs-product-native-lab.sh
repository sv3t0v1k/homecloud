#!/bin/bash
# Isolated synthetic VM only. Never invoke on HomeCloud test/prod/user host.
set -euo pipefail
[[ $(hostname) == hc110-nfs-lab && $(uname -m) == x86_64 && $EUID = 0 ]] || exit 99
BASE=/var/tmp/hc110-nfs-product;SRC=$BASE/server; S=hc110-product-s; C=hc110-product-c
[[ -d $BASE/native && ! -e $SRC && ! -e $BASE/product-server-ready && ! -e /run/netns/$S && ! -e /run/netns/$C ]] || exit 99
HOST_MNT=$(readlink /proc/self/ns/mnt)
# The addon is separate; existing external-read.c is compiled unmodified.
for name in external-read nfs-identity;do gcc -std=c11 -O2 -fPIC -shared -Wall -Wextra -Werror -I/usr/include/node "$BASE/native/$name.c" -o "$BASE/native/$name.node";done
mkdir -p "$SRC/folder";printf abcdefgh > "$SRC/folder/file";printf 'hc110-nfs-product-marker' > "$SRC/.homecloud-nfs-source"
printf synthetic > "$SRC/hardtarget";ln "$SRC/hardtarget" "$SRC/hardlink";ln -s folder/file "$SRC/symlink";mkfifo "$SRC/fifo";chown -R 1001:65533 "$SRC";chmod 0755 "$SRC" "$SRC/folder"
made_wrapper=0
if [[ ! -e /external-libraries ]];then mkdir -m0755 /external-libraries;made_wrapper=1;fi
[[ -d /external-libraries && -z $(ls -A /external-libraries) ]] || exit 99
cleanup(){
  set +e
  ip -n "$S" link set hcnfsp-s up 2>/dev/null
  for ns in "$C" "$S";do for p in $(ip netns pids "$ns" 2>/dev/null);do kill -TERM "$p" 2>/dev/null;done;done
  sleep 1
  for ns in "$C" "$S";do for p in $(ip netns pids "$ns" 2>/dev/null);do kill -KILL "$p" 2>/dev/null;done;ip netns del "$ns" 2>/dev/null;done
  if [[ $made_wrapper == 1 ]];then rmdir /external-libraries 2>/dev/null;fi
  echo '=== HOME namespace listeners after cleanup ===';ss -lntup
}
trap cleanup EXIT
ip netns add "$S";ip netns add "$C";ip link add hcnfsp-s type veth peer name hcnfsp-c;ip link set hcnfsp-s netns "$S";ip link set hcnfsp-c netns "$C"
ip -n "$S" link set lo up;ip -n "$C" link set lo up;ip -n "$S" addr add 10.77.0.1/30 dev hcnfsp-s;ip -n "$C" addr add 10.77.0.2/30 dev hcnfsp-c;ip -n "$S" link set hcnfsp-s up;ip -n "$C" link set hcnfsp-c up
ip netns exec "$S" bash -s -- "$BASE" "$HOST_MNT" > "$BASE/product-server.log" 2>&1 <<'SERVER' &
set -euxo pipefail
BASE=$1;[[ $(readlink /proc/self/ns/mnt) != "$2" ]] || exit 99;mount --make-rprivate /
modprobe nfsd;mount -t nfsd nfsd /proc/fs/nfsd
rpcbind -f -w -h 10.77.0.1 > "$BASE/product-rpcbind.log" 2>&1 & rb=$!;sleep 1
rpc.mountd -F -N 3 > "$BASE/product-mountd.log" 2>&1 & md=$!
trap 'rpc.nfsd 0 || true;exportfs -u 10.77.0.2:"$BASE/server" || true;kill "$md" "$rb" 2>/dev/null || true' EXIT
# Remove ONLY any residual synthetic export from the previous lab. No system export.
exportfs -u 10.77.0.2:/var/tmp/hc110-nfs-lab/server 2>/dev/null || true
exportfs -i -o ro,root_squash,sync,no_subtree_check,fsid=0 10.77.0.2:"$BASE/server"
rpc.nfsd -N 3 -U -H 10.77.0.1 -G 20 -L 10 2
: > "$BASE/product-server-ready";while sleep 2;do :;done
SERVER
for i in $(seq 1 30);do test ! -f "$BASE/product-server-ready" || break;sleep 1;done
if [[ ! -f $BASE/product-server-ready ]];then cat "$BASE/product-server.log";exit 1;fi
if ss -lntup | grep -Eq ':(111|2049)[[:space:]]';then exit 97;fi
ip netns exec "$C" bash -s -- "$BASE" "$HOST_MNT" <<'CLIENT'
set -euxo pipefail
BASE=$1;[[ $(readlink /proc/self/ns/mnt) != "$2" ]] || exit 99;mount --make-rprivate /
mount -t tmpfs -o mode=0755,nosuid,nodev tmpfs /external-libraries
MNT=/external-libraries/one/export;mkdir -p "$MNT"
trap 'ip -n hc110-product-s link set hcnfsp-s up || true;umount "$MNT" 2>/dev/null || true;umount /external-libraries 2>/dev/null || true' EXIT
OPTS=ro,hard,vers=4.2,proto=tcp,sec=sys,lookupcache=none,nosuid,nodev,noexec,timeo=10,retrans=2
timeout 20 mount -t nfs -o "$OPTS" 10.77.0.1:/ "$MNT"
findmnt -rn -o SOURCE,FSTYPE,OPTIONS "$MNT"
# Grace period can block the first OPEN; do not score it as a product timeout.
[[ $(timeout 35 cat "$MNT/folder/file") == abcdefgh ]]
USER=(setpriv --no-new-privs --reuid=1001 --regid=65533 --clear-groups --inh-caps=-all --ambient-caps=-all --bounding-set=-all)
timeout 45 "${USER[@]}" node "$BASE/test/nfs-worker-native.cjs"
# Real hard mount, isolated blackhole; restore independently, never touch LAN.
ip -n hc110-product-s link set hcnfsp-s down
(sleep 3;ip -n hc110-product-s link set hcnfsp-s up) & restore=$!
timeout 15 "${USER[@]}" node "$BASE/test/nfs-worker-outage-native.cjs";wait "$restore"
# The original authority proof must work after reconnect. Then verify underlay denied.
"${USER[@]}" node - "$BASE" <<'JS'
const base=process.argv[2];const fs=require('node:fs');const assert=require('node:assert/strict');const {NfsWorkerSupervisor}=require(base+'/dist/external-libraries/nfs/nfs-supervisor.js');(async()=>{const request=JSON.parse(fs.readFileSync(base+'/proof-request.json'));const worker=new NfsWorkerSupervisor();const r=JSON.parse((await worker.run('one',request)).toString());assert.equal(r.op,'probe');console.log('NFS_PRODUCT_WORKER_RECONNECT_PASS');})().catch(e=>{console.error(e);process.exitCode=1;});
JS
umount "$MNT"
"${USER[@]}" node - "$BASE" <<'JS'
const base=process.argv[2];const fs=require('node:fs');const assert=require('node:assert/strict');const {NfsWorkerSupervisor}=require(base+'/dist/external-libraries/nfs/nfs-supervisor.js');(async()=>{const request=JSON.parse(fs.readFileSync(base+'/proof-request.json'));const worker=new NfsWorkerSupervisor();await assert.rejects(worker.run('one',request),/worker failed/i);console.log('NFS_PRODUCT_WORKER_UNDERLAY_DENIED');})().catch(e=>{console.error(e);process.exitCode=1;});
JS
CLIENT
echo NFS_PRODUCT_NATIVE_LAB_PASS
