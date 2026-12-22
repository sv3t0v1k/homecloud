#!/bin/bash
set -Eeuo pipefail
umask 077
stage=guard
STATUS=/dev/virtio-ports/hc.status
for i in {1..45}; do [[ -c "$STATUS" ]] && break; sleep 1; done
[[ -c "$STATUS" ]]
trap 'printf "{\"phase\":\"STOP\",\"stage\":\"%s\"}\n" "$stage" > "$STATUS"' ERR
. /etc/hc-folder-test.env
[[ "$HC_SHA" =~ ^[0-9a-f]{40}$ && "$HC_ID" =~ ^[0-9a-f]{12}$ && "$HC_MARK" =~ ^[0-9a-f]{32}$ ]]
[[ $(cat /sys/class/dmi/id/product_serial) = "hc-$HC_ID" ]]
stage=disks
install -d -m 755 /opt/hc-folder /mnt/hc-folder-input "/mnt/hc-folder-qa-$HC_MARK"
udevadm settle --timeout=45

for role in hdd ssd postgres; do
  case "$role" in hdd) serial=H; uuid=$HDD_UUID;; ssd) serial=S; uuid=$SSD_UUID;; postgres) serial=D; uuid=$PG_UUID;; esac
  dev=$(readlink -e "/dev/disk/by-uuid/$uuid")
  [[ -b "$dev" && $(blkid -s TYPE -o value "$dev") = ext4 ]]
  [[ $(lsblk -dnro SERIAL "$dev" | xargs) = "HC$HC_ID$serial" ]]
  target="/mnt/hc-folder-qa-$HC_MARK/$role"
  install -d -m 755 "$target"
  mount -t ext4 -o nodev,nosuid,noexec -- "$dev" "$target"
  test "$(findmnt -rn -M "$target" -o UUID)" = "$uuid"
  printf 'homecloud-folder-qa:%s:%s\n' "$HC_MARK" "$role" > "$target/hc-fixture-owned"
  chmod 444 "$target/hc-fixture-owned"
done
test "$(findmnt -rn -o MAJ:MIN -M "/mnt/hc-folder-qa-$HC_MARK/hdd")" != "$(findmnt -rn -o MAJ:MIN -M "/mnt/hc-folder-qa-$HC_MARK/ssd")"
stage=inputs
[[ -b /dev/disk/by-label/HCFOLDERINPUT ]]
mount -t iso9660 -o ro,nosuid,nodev,noexec /dev/disk/by-label/HCFOLDERINPUT /mnt/hc-folder-input
(cd /mnt/hc-folder-input && sha256sum --strict -c SHA256SUMS)
tar --extract --gzip --no-same-owner --file /mnt/hc-folder-input/browser.tar.gz --directory /opt/hc-folder
CHROMIUM=/opt/hc-folder/browsers/chromium-1234/chrome-linux64/chrome
test -x "$CHROMIUM"
stage=chromium-sandbox
restriction=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
if [[ -f "$restriction" && $(cat "$restriction") = 1 ]]; then
  cat >/etc/apparmor.d/hc-folder-chromium <<'POLICY'
abi <abi/4.0>,
include <tunables/global>
profile hc-folder-chromium /opt/hc-folder/browsers/chromium-1234/chrome-linux64/chrome flags=(unconfined) {
  userns,
}
POLICY
  apparmor_parser -a /etc/apparmor.d/hc-folder-chromium
fi
stage=user
useradd --create-home --shell /usr/sbin/nologin --groups docker fixture-owner
install -d -o fixture-owner -g fixture-owner -m 700 /home/fixture-owner/source
# The enclosing source directory stays 0700; only its checked archive entries
# need their portability modes for subsequent Docker COPY into the image.
runuser -u fixture-owner -- /bin/sh -eu -c '
  umask 022
  exec tar --extract --gzip --no-same-owner --file "$1" --directory "$2"
' hc-fixture-unpack /mnt/hc-folder-input/source.tar.gz /home/fixture-owner/source
test "$(stat -c %a /home/fixture-owner/source)" = 700
test "$(stat -c %a /home/fixture-owner/source/backend/test/frontend-ssd-browser)" = 755
test "$(stat -c %a /home/fixture-owner/source/backend/test/frontend-ssd-browser/server.cjs)" = 644
for role in hdd ssd postgres; do chown fixture-owner:fixture-owner "/mnt/hc-folder-qa-$HC_MARK/$role"; done
systemctl start docker
test -S /var/run/docker.sock
stage=fixture
/usr/bin/python3 -IB /opt/hc-folder/fixture-staged-runner.py
chown root:fixture-owner /home/fixture-owner/run-folder-staged.sh
chmod 0440 /home/fixture-owner/run-folder-staged.sh
oom_count() { awk '$1=="oom_kill"{print $2; found=1} END{if(!found)print -1}' /proc/vmstat; }
oom_before=$(oom_count)
if runuser -u fixture-owner -- env -i HOME=/home/fixture-owner PATH=/opt/hc-folder:/usr/bin:/bin LANG=C.UTF-8 \
  HOMECLOUD_CHROMIUM_BINARY="$CHROMIUM" HOMECLOUD_PLAYWRIGHT_DIR=/opt/hc-folder/node_modules/playwright \
  HOMECLOUD_FOLDER_TEST_SHA="$HC_SHA" HOMECLOUD_FOLDER_GUEST_MARK="$HC_MARK" \
  HOMECLOUD_BROWSER_WORKDIR=/home/fixture-owner/run \
  /bin/bash -c 'set -euC; umask 077; exec 3>"$HOME/fixture-stages.receipt"; exec /bin/bash "$1"' \
  hc-folder-receipt /home/fixture-owner/run-folder-staged.sh </dev/null >/dev/null 2>&1; then
  :
else
  rc=$?
  trap - ERR
  /usr/bin/python3 -IB /opt/hc-folder/fixture-diagnostic.py "$rc" "$oom_before" "$(oom_count)" > "$STATUS"
  exit "$rc"
fi
stage=proof
/opt/hc-folder/node - /home/fixture-owner/run/folder-browser-result.json "$HC_SHA" > "$STATUS" <<'NODE'
const fs=require("node:fs"), assert=require("node:assert/strict"); const result=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
const large=result.checks.find(c=>c.name==="large-nested-browser-folder-reloaded-and-finalized-on-hdd");
assert.equal(result.ok,true); assert.equal(result.stage,"complete"); assert.equal(large.files,146); assert.equal(large.folders,37);
assert.equal(large.distinctDevices,3); assert.ok(Number.isSafeInteger(large.bytes)&&large.bytes>52*1024**2);
assert.ok(large.retryAfterMs>=1000&&large.nativeCompleteResponses>=2&&large.previouslyAcceptedPartNotResent===true);
console.log(JSON.stringify({phase:"PASS",source:process.argv[3],files:large.files,folders:large.folders,bytes:large.bytes,devices:3,
  retryAfterMs:large.retryAfterMs,nativeCompleteResponses:large.nativeCompleteResponses,reloaded:true}));
NODE
trap - ERR
