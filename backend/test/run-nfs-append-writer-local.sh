#!/bin/sh
# Offline synthetic qualification. No Linux mount, Docker, real NAS, backend
# env file or existing DB. Only a fresh PG16 Unix socket with private permissions.
set -eu
cd "$(dirname "$0")/.."
test -x ./node_modules/.bin/jest
pg=${PG16_BIN:-$(pg_config --bindir)}
"$pg/postgres" --version | grep -Eq 'PostgreSQL\) 16\.'
tmp=$(mktemp -d /tmp/hc110-nfs-append-ops-pg.XXXXXXXX)
case "$tmp" in /tmp/hc110-nfs-append-ops-pg.*) ;; *) exit 1 ;; esac
cleanup() {
  result=$?
  trap - EXIT HUP INT TERM
  if test -f "$tmp/data/postmaster.pid"; then
    "$pg/pg_ctl" -D "$tmp/data" -m fast -w stop || exit 1
  fi
  # Only this invocation's own mktemp cluster, never an operator's data.
  if test ! -f "$tmp/data/postmaster.pid"; then rm -rf -- "$tmp"; fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
umask 077
mkdir "$tmp/socket"
"$pg/initdb" -D "$tmp/data" -U fixture -A trust --no-locale > "$tmp/init.log"
"$pg/pg_ctl" -D "$tmp/data" -l "$tmp/pg.log" -w -o "-k $tmp/socket -p 55439 -c listen_addresses='' -c fsync=on -c synchronous_commit=on" start
npm run build
HOMECLOUD_NFS_APPEND_TEST_PG_SOCKET="$tmp/socket" ./node_modules/.bin/jest --runInBand --runTestsByPath \
  src/external-libraries/nfs-append/*.spec.ts \
  src/external-libraries/nfs/nfs-profile.spec.ts \
  src/external-libraries/nfs/nfs-supervisor.spec.ts \
  src/external-libraries/nfs/nfs-worker-client.spec.ts \
  src/external-libraries/nfs/nfs-worker-core.spec.ts
