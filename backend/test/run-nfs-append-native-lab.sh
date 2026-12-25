#!/bin/bash
# Disconnected from all operational HomeCloud and NAS systems.
set -euo pipefail
[[ $(hostname) == hc110-nfs-lab && $(uname -m) == x86_64 && $EUID == 0 ]] || exit 99
BASE=/var/tmp/hc110-nfs-append-core
[[ $(realpath "$(dirname "$0")/..") == "$BASE" && -f $BASE/native/nfs-append.c ]] || exit 99
S=hc110-rwc-s; C=hc110-rwc-c; WRAP=/external-libraries-rw; HOST_MNT=$(readlink /proc/self/ns/mnt)
[[ ! -e $WRAP && ! -e /run/netns/$S && ! -e /run/netns/$C && ! -e $BASE/server ]] || exit 99
if ss -lntup | grep -Eq ':(111|2049)[[:space:]]';then exit 97;fi
gcc -std=c11 -O2 -fPIC -shared -Wall -Wextra -Werror -I/usr/include/node "$BASE/native/nfs-append.c" -o "$BASE/native/nfs-append.node"
node --version
mkdir -p "$BASE/server/.homecloud-nfs-staging" "$BASE/server/inbox"
chmod 755 "$BASE" "$BASE/server" "$BASE/server/inbox"
chown 1001:65533 "$BASE/server/.homecloud-nfs-staging" "$BASE/server/inbox"
chmod 700 "$BASE/server/.homecloud-nfs-staging"
printf 'hc110 product RW marker' > "$BASE/server/.homecloud-nfs-source"
printf untouched > "$BASE/server/inbox/existing.bin"
chmod 444 "$BASE/server/.homecloud-nfs-source" "$BASE/server/inbox/existing.bin"
ln -s .homecloud-nfs-source "$BASE/server/symlink"
mkdir "$WRAP"
cleanup(){
  local status=$?
  trap - EXIT
  set +e
  ip -n "$S" link set hcrwc-s up 2>/dev/null
  for ns in "$C" "$S";do for p in $(ip netns pids "$ns" 2>/dev/null);do kill -TERM "$p" 2>/dev/null;done;done
  sleep 1
  for ns in "$C" "$S";do
    for p in $(ip netns pids "$ns" 2>/dev/null);do kill -KILL "$p" 2>/dev/null;done
    ip netns del "$ns" 2>/dev/null
  done
  rmdir "$WRAP"
  if [[ -e /run/netns/$S || -e /run/netns/$C || -e $WRAP ]] || ss -lntup|grep -Eq ':(111|2049)[[:space:]]';then status=97;fi
  ss -lntup
  if ((status==0));then echo NFS_APPEND_CORE_CLEANUP_CONFIRMED;fi
  exit "$status"
}
trap cleanup EXIT
ip netns add "$S";ip netns add "$C"
ip link add hcrwc-s type veth peer name hcrwc-c
ip link set hcrwc-s netns "$S";ip link set hcrwc-c netns "$C"
ip -n "$S" link set lo up;ip -n "$C" link set lo up
ip -n "$S" addr add 10.77.0.1/30 dev hcrwc-s;ip -n "$C" addr add 10.77.0.2/30 dev hcrwc-c
ip -n "$S" link set hcrwc-s up;ip -n "$C" link set hcrwc-c up
ip netns exec "$S" bash -s -- "$BASE" "$HOST_MNT" > "$BASE/server.log" 2>&1 <<'SERVER' &
set -euo pipefail
BASE=$1;[[ $(readlink /proc/self/ns/mnt) != "$2" ]] || exit 99;mount --make-rprivate /
modprobe nfsd;mount -t nfsd nfsd /proc/fs/nfsd
rpcbind -f -w -h 10.77.0.1 > "$BASE/rpcbind.log" 2>&1 & rb=$!;sleep 1
rpc.mountd -F -N 3 > "$BASE/mountd.log" 2>&1 & md=$!
trap 'rpc.nfsd 0 || true;exportfs -u 10.77.0.2:"$BASE/server" || true;kill "$md" "$rb" 2>/dev/null || true' EXIT
exportfs -i -o rw,root_squash,sync,no_subtree_check,fsid=0 10.77.0.2:"$BASE/server"
exportfs -v > "$BASE/export-options"
grep -Eq '[(,]sync[,)]' "$BASE/export-options"
grep -Eq '[(,]root_squash[,)]' "$BASE/export-options"
rpc.nfsd -N 3 -U -H 10.77.0.1 -G 20 -L 10 2
: > "$BASE/server-ready";while sleep 2;do :;done
SERVER
for i in $(seq 1 30);do [[ ! -f $BASE/server-ready ]] || break;sleep 1;done
[[ -f $BASE/server-ready ]] || { cat "$BASE/server.log";exit 1; }
cat "$BASE/export-options"
if ss -lntup|grep -Eq ':(111|2049)[[:space:]]';then exit 97;fi
ip netns exec "$C" bash -s -- "$BASE" "$HOST_MNT" "$WRAP" <<'CLIENT'
set -euo pipefail
BASE=$1;[[ $(readlink /proc/self/ns/mnt) != "$2" ]] || exit 99;mount --make-rprivate /
WRAP=$3;MNT=$WRAP/nas/export
mount -t tmpfs -o mode=0755,nosuid,nodev tmpfs "$WRAP";mkdir -p "$MNT"
trap 'umount "$MNT" 2>/dev/null || true;umount "$WRAP" 2>/dev/null || true' EXIT
USER=(setpriv --no-new-privs --reuid=1001 --regid=65533 --clear-groups --inh-caps=-all --ambient-caps=-all --bounding-set=-all)
"${USER[@]}" node "$BASE/test/nfs-append-native.cjs" underlay
OPTS=rw,hard,vers=4.2,proto=tcp,sec=sys,lookupcache=none,nosuid,nodev,noexec,timeo=10,retrans=2
timeout 35 mount -t nfs -o "$OPTS" 10.77.0.1:/ "$MNT"
findmnt -rn -o SOURCE,FSTYPE,OPTIONS "$MNT"
timeout 35 cat "$MNT/.homecloud-nfs-source" >/dev/null
timeout 90 "${USER[@]}" node "$BASE/test/nfs-append-native.cjs"
umount "$MNT"
"${USER[@]}" node "$BASE/test/nfs-append-native.cjs" underlay
umount "$WRAP";trap - EXIT
CLIENT
