#!/bin/sh
# Проверка выполняется ДО initdb, migrations и любого штатного helper writer.
# Никакой записи, ожидания mount или fallback. Root/Docker admin вне модели защиты.
set -eu
stop() { echo 'STOP: HomeCloud startup disk gate' >&2; exit 1; }
[ "$#" -ge 2 ] || stop
role=$1; shift
case "$role" in
  db) data=/var/lib/postgresql/data; [ "${PGDATA:-$data}" = "$data" ] || stop;;
  backend) data=/storage; [ "${STORAGE_PATH:-$data}" = "$data" ] || stop;;
  *) stop;;
esac
check() {
config=/run/homecloud/startup.gate
[ -f "$config" ] && [ ! -L "$config" ] || stop
[ "$(stat -c '%u:%g:%a' "$config")" = '0:0:644' ] || stop
# Единственная строка без shell interpolation; пути с пробелами не поддерживаются.
[ "$(wc -l < "$config" | tr -d ' ')" = 1 ] || stop
IFS=' ' read -r configured_role uuid host_mount host_data uid gid identity_mode required_upload_uuid extra < "$config" || stop
[ "$configured_role" = "$role" ] && [ -z "$extra" ] || stop
identity_mode=${identity_mode:-dedicated}
upload_required=false
case "$identity_mode" in
  dedicated) [ -z "$required_upload_uuid" ] || stop;;
  system-root-lvm)
    [ "$role" = db ] && [ "$host_mount" = / ] && [ -z "$required_upload_uuid" ] || stop;;
  dedicated-upload-on)
    [ "$role" = backend ] || stop
    case "$required_upload_uuid" in ''|*[!a-zA-Z0-9-]*) stop;; esac
    [ "$required_upload_uuid" != "$uuid" ] || stop
    [ "$(stat -c '%u:%g:%a:%h' "$config")" = '0:0:644:1' ] || stop
    # This gate is mandatory even when the optional Compose override is lost.
    awk -v target="$config" '
      $5==target {n++; if ($6 !~ /(^|,)ro(,|$)/) bad=1}
      END {exit (n!=1 || bad)}
    ' /proc/self/mountinfo || stop
    printf '%s %s %s %s %s %s dedicated-upload-on %s\n' \
      "$configured_role" "$uuid" "$host_mount" "$host_data" \
      "$uid" "$gid" "$required_upload_uuid" | cmp -s - "$config" || stop
    upload_required=true
    identity_mode=dedicated;;
  *) stop;;
esac
case "$uuid" in ''|*[!a-zA-Z0-9-]*) stop;; esac
case "$uid:$gid" in *[!0-9:]*|:|0:*|*:0) stop;; esac
case "$host_mount:$host_data" in *[!a-zA-Z0-9_./:-]*|*..*) stop;; esac
case "$host_data" in /|*/|[!/]*) stop;; esac
if [ "$identity_mode" = system-root-lvm ]; then
  relative=$host_data
else
  case "$host_mount" in /|*/|[!/]*) stop;; esac
  case "$host_data" in "$host_mount"/*) relative=${host_data#"$host_mount"};; *) stop;; esac
fi

# Устройство берётся из udev UUID alias на host. Читаем только metadata, не block I/O.
device=/run/homecloud/dev/disk/by-uuid/$uuid
[ -L "$device" ] || stop
alias=$(readlink "$device")
case "$alias" in ../../*) node=${alias#../../};; *) stop;; esac
case "$node" in ''|*[!a-zA-Z0-9_-]*) stop;; esac
[ -b "$device" ] || stop
major_hex=$(stat -L -c '%t' "$device"); minor_hex=$(stat -L -c '%T' "$device")
expected_device="$((0x$major_hex)):$((0x$minor_hex))"
expected_source=/dev/$node

# Dedicated retains exact textual source. Root LVM may expose /dev/mapper/name
# in mountinfo but /dev/dm-N in UUID alias. Compare block metadata, never read I/O.
source_matches() {
  if [ "$identity_mode" = dedicated ]; then
    [ "$1" = "$expected_source" ]
  else
    case "$node" in dm-[0-9]*) :;; *) return 1;; esac
    case "$1" in /dev/mapper/*|/dev/dm-*) :;; *) return 1;; esac
    case "$1" in *[!a-zA-Z0-9_./-]*|*..*) return 1;; esac
    source_device=/run/homecloud/dev/${1#/dev/}
    [ -b "$source_device" ] || return 1
    source_major=$(stat -L -c '%t' "$source_device") || return 1
    source_minor=$(stat -L -c '%T' "$source_device") || return 1
    [ "$((0x$source_major)):$((0x$source_minor))" = "$expected_device" ]
  fi
}

# exact target, один mount, ext4/xfs; вывод только числовой identity/root/options.
mount_record() {
  awk -v target="$2" '
    $5 == target { n++; for(i=7;i<=NF;i++) if($i=="-") {
      if($(i+1)!="ext4" && $(i+1)!="xfs") exit 2;
      print $3, $4, $6, $(i+2), $(i+3)
    }}
    END { if(n!=1) exit 2 }
  ' "$1"
}
record=$(mount_record /run/homecloud/host-mountinfo "$host_mount") || stop
set -- $record
[ "$#" = 5 ] && [ "$1" = "$expected_device" ] && [ "$2" = / ] && source_matches "$4" || stop
if [ "$identity_mode" = system-root-lvm ]; then
  awk '$5=="/" {for(i=7;i<=NF;i++) if($i=="-") {if($(i+1)!="ext4") exit 1}}' /run/homecloud/host-mountinfo || stop
fi
case ",$3," in *,rw,*) :;; *) stop;; esac
case ",$5," in *,rw,*) :;; *) stop;; esac
# Проверяем собственный bind: правильный host mount НЕ исправляет старый underlay bind.
record=$(mount_record /proc/self/mountinfo "$data") || stop
set -- $record
[ "$#" = 5 ] && [ "$1" = "$expected_device" ] && [ "$2" = "$relative" ] && source_matches "$4" || stop
case ",$3," in *,rw,*) :;; *) stop;; esac
case ",$5," in *,rw,*) :;; *) stop;; esac
awk -v root="$data/" 'index($5,root)==1 {bad=1} END {exit bad}' /proc/self/mountinfo || stop
[ "$(readlink -f "$data")" = "$data" ] || stop
[ "$(stat -c '%u:%g:%a' "$data")" = "$uid:$gid:700" ] || stop

# Marker вне PGDATA: initdb требует пустой каталог; marker не включается в D1 swap.
marker=/run/homecloud/volume-marker
[ -f "$marker" ] && [ ! -L "$marker" ] || stop
[ "$(stat -c '%u:%g:%a' "$marker")" = "$uid:$gid:400" ] || stop
[ "$(cat "$marker")" = "homecloud-v1 $role $uuid" ] || stop
record=$(mount_record /proc/self/mountinfo "$marker") || stop
set -- $record
[ "$#" = 5 ] && [ "$1" = "$expected_device" ] && [ "$2" = "${relative%/*}/.homecloud-$role" ] && source_matches "$4" || stop

if [ "$role" = backend ]; then
  [ "$(readlink -f "$data/.tmp")" = "$data/.tmp" ] || stop
  [ -d "$data/.tmp" ] && [ "$(stat -c '%u:%g:%a' "$data/.tmp")" = "$uid:$gid:700" ] || stop
else
  [ ! -L "$data/pg_wal" ] && [ ! -L "$data/pg_tblspc" ] || stop
  if [ -d "$data/pg_tblspc" ]; then
    [ -z "$(ls -A "$data/pg_tblspc")" ] || stop
  fi
fi
}
check

# Optional upload SSD: independent of permanent storage.
# Never create paths or enroll a replacement volume here.
check_upload() {
  upload_data=/ssd
  upload_config=/run/homecloud/startup-upload.gate

  [ "${UPLOAD_SSD_RECOVERY_MODE-manual}" = manual ] || stop
  # Runtime ENV cannot choose a different mode from the mandatory host gate.
  [ "${UPLOAD_SSD_ENABLED-false}" = "$upload_required" ] || stop

  case "${UPLOAD_SSD_ENABLED-false}" in
    false)
      [ -z "${UPLOAD_SSD_PATH+x}${UPLOAD_SSD_MOUNT_SOURCE+x}${UPLOAD_SSD_MOUNT_ROOT+x}${UPLOAD_SSD_FS_TYPE+x}" ] || stop
      [ ! -e "$upload_config" ] && [ ! -L "$upload_config" ] || stop
      awk -v root="$upload_data" -v gate="$upload_config" '
        $5==root || index($5,root "/")==1 || $5==gate {bad=1}
        END {exit bad}
      ' /proc/self/mountinfo || stop
      return 0
      ;;
    true) ;;
    *) stop;;
  esac

  [ "${UPLOAD_SSD_PATH-}" = /ssd ] || stop
  [ "${UPLOAD_SSD_MOUNT_ROOT-}" = /homecloud-upload ] || stop

  [ -f "$upload_config" ] && [ ! -L "$upload_config" ] || stop
  [ "$(stat -c '%u:%g:%a:%h' "$upload_config")" = '0:0:644:1' ] || stop

  # Exact readonly file mount, not an image-local configuration.
  awk -v target="$upload_config" '
    $5==target {
      n++
      if ($6 !~ /(^|,)ro(,|$)/) bad=1
    }
    END {exit (n!=1 || bad)}
  ' /proc/self/mountinfo || stop

  IFS=' ' read -r upload_role upload_uuid upload_mount upload_host_data upload_uid upload_gid upload_source upload_fs extra < "$upload_config" || stop

  [ "$upload_role" = upload ] && [ -z "$extra" ] || stop
  [ "$upload_uid:$upload_gid" = '1001:65533' ] || stop

  case "$upload_uuid" in
    ''|*[!a-zA-Z0-9-]*) stop;;
  esac
  [ "$upload_uuid" = "$required_upload_uuid" ] || stop

  case "$upload_mount" in
    /|*/|[!/]*) stop;;
  esac

  case "$upload_mount" in
    *[!a-zA-Z0-9_./-]*|*..*|*//*|*/./*|*/.) stop;;
  esac

  [ "$upload_host_data" = "$upload_mount/homecloud-upload" ] || stop

  case "$upload_source" in
    /dev/*) ;;
    *) stop;;
  esac

  upload_node=${upload_source#/dev/}
  case "$upload_node" in
    ''|*[!a-zA-Z0-9_-]*) stop;;
  esac

  case "$upload_fs" in
    ext4|xfs) ;;
    *) stop;;
  esac

  [ "${UPLOAD_SSD_MOUNT_SOURCE-}" = "$upload_source" ] || stop
  [ "${UPLOAD_SSD_FS_TYPE-}" = "$upload_fs" ] || stop

  # Reject trailing data, extra lines and noncanonical spacing.
  printf '%s %s %s %s %s %s %s %s\n' \
    "$upload_role" "$upload_uuid" "$upload_mount" \
    "$upload_host_data" "$upload_uid" "$upload_gid" \
    "$upload_source" "$upload_fs" |
    cmp -s - "$upload_config" || stop

  device=/run/homecloud/dev/disk/by-uuid/$upload_uuid

  [ -L "$device" ] && [ -b "$device" ] || stop
  [ "$(readlink "$device")" = "../../$upload_node" ] || stop

  major_hex=$(stat -L -c '%t' "$device") || stop
  minor_hex=$(stat -L -c '%T' "$device") || stop

  upload_device="$((0x$major_hex)):$((0x$minor_hex))"

  # Check the exact kernel mount records, including superblock rw.
  upload_record() {
    awk -v target="$2" -v expected_root="$3" \
        -v dev="$upload_device" -v source="$upload_source" \
        -v fs="$upload_fs" '
      $5==target {
        n++
        if ($3!=dev || $4!=expected_root ||
            $6 !~ /(^|,)rw(,|$)/) bad=1
        found=0
        for(i=7;i<=NF;i++) if($i=="-") {
          found++
          if ($(i+1)!=fs || $(i+2)!=source ||
              $(i+3) !~ /(^|,)rw(,|$)/) bad=1
        }
        if(found!=1) bad=1
      }
      index($5,target "/")==1 {bad=1}
      END {exit (n!=1 || bad)}
    ' "$1"
  }

  upload_record /run/homecloud/host-mountinfo "$upload_mount" / || stop

  # The host filesystem must not be mounted at a second target.
  awk -v dev="$upload_device" '
    $3==dev {n++}
    END {exit (n!=1)}
  ' /run/homecloud/host-mountinfo || stop

  upload_record /proc/self/mountinfo "$upload_data" /homecloud-upload || stop

  [ -d "$upload_data" ] && [ ! -L "$upload_data" ] || stop
  [ "$(readlink -f "$upload_data")" = "$upload_data" ] || stop
  [ "$(stat -c '%u:%g:%a' "$upload_data")" = '1001:65533:700' ] || stop

  # Do not let the staging bind share the permanent-storage device.
  upload_dev=$(stat -c '%d' "$upload_data") || stop
  storage_dev=$(stat -c '%d' "$data") || stop
  case "$upload_dev" in ''|*[!0-9]*) stop;; esac
  case "$storage_dev" in ''|*[!0-9]*) stop;; esac
  [ "$upload_dev" != "$storage_dev" ] || stop

  # Bounded nonblocking marker read. No symlink or hardlink admission.
  node -e '
    const fs = require("node:fs");
    const root = process.argv[1];
    const marker = root + "/.homecloud-storage-identity";
    const expected = Buffer.from(
      "{\"version\":1,\"storageLocationId\":\"99ca4521-b94d-4d54-94a8-7c207af52202\",\"machineKey\":\"ssd-upload-workspace\",\"mountKey\":\"ssd-upload-storage\"}\n"
    );

    let fd;
    try {
      const parent = fs.lstatSync(root);
      const before = fs.lstatSync(marker);
      fd = fs.openSync(marker,
        fs.constants.O_RDONLY |
        fs.constants.O_NOFOLLOW |
        fs.constants.O_NONBLOCK);

      const info = fs.fstatSync(fd);
      const same = (a,b) => a.dev === b.dev && a.ino === b.ino;

      if (!info.isFile() ||
          !same(before,info) ||
          info.nlink !== 1 ||
          info.dev !== parent.dev ||
          info.uid !== parent.uid ||
          info.gid !== parent.gid ||
          (info.mode & 0o7777) !== 0o600 ||
          info.size !== expected.length) throw Error();

      const buf = Buffer.alloc(expected.length+1);
      const n = fs.readSync(fd,buf,0,buf.length,0);

      if (n !== expected.length ||
          !buf.subarray(0,n).equals(expected) ||
          !same(info,fs.lstatSync(marker))) throw Error();

    } catch {
      process.exitCode = 1;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  ' "$upload_data" || stop
}

if [ "$role" = backend ]; then
  check_upload
fi

# Durable host maintenance inhibitor. DB has a separate startup role.
# The check uses Node already present in both old and new backend images.
if [ "$role" = backend ]; then
  maintenance=/run/homecloud/maintenance

  [ -d "$maintenance" ] && [ ! -L "$maintenance" ] || stop
  [ "$(stat -c '%u:%g:%a' "$maintenance")" = '0:0:711' ] || stop
  [ "$(readlink -f "$maintenance")" = "$maintenance" ] || stop

  # Require the exact readonly bind mount, not a directory in the image.
  awk -v target="$maintenance" '
    $5 == target {
      count++
      if ($6 !~ /^ro(,|$)/) bad=1
    }
    END { exit (count != 1 || bad) }
  ' /proc/self/mountinfo || stop

  # Distinguish ENOENT from EACCES and other inspection errors.
  # Existing files, symlinks (including dangling ones), and errors deny.
  maintenance_mode=normal
  restore_token=""

  # Only the normal SSD API entrypoint may consume a root-issued
  # transaction startup grant. Operator CLI and offline helpers never do.
  if [ "$upload_required" = true ] && [ "$#" = 2 ] &&
     [ "$1" = node ] && [ "$2" = dist/main.js ]; then
    maintenance_mode=ssd-update-startup
  fi

  if [ "$#" = 3 ] && [ "$1" = node ] &&
     [ "$2" = dist/files/file-copy-recovery-cli.js ]; then
    maintenance_mode=offline-copy-recovery
  fi

  if [ "$#" = 4 ] && [ "$1" = node ] &&
     [ "$2" = docker/copy-root-fence-supervisor.cjs ] &&
     [ "$3" = --restore-migration ]; then
    maintenance_mode=restore-migration
    restore_token="$4"
  fi

  node -e '
    const fs = require("node:fs");
    const filename = process.argv[1];
    const mode = process.argv[2];
    const token = process.argv[3];

    const privateMarker = (entry) =>
      entry.isFile() &&
      !entry.isSymbolicLink() &&
      entry.uid === 0n &&
      entry.gid === 0n &&
      (entry.mode & 0o7777n) === 0o600n &&
      entry.nlink === 1n;

    try {
      if (mode === "restore-migration") {
        if (!/^[a-f0-9]{32}$/.test(token)) {
          throw new Error("invalid restore token");
        }
        const marker = fs.lstatSync(filename, { bigint: true });
        const permit = fs.lstatSync(
          require("node:path").join(
            require("node:path").dirname(filename),
            "restore-migration." + token + "." + marker.dev + "." + marker.ino
          ), { bigint: true }
        );
        if (!privateMarker(marker) || !privateMarker(permit)) {
          throw new Error("invalid restore authorization");
        }
        process.exit(0);
      }

      if (mode === "ssd-update-startup") {
        let marker;
        try {
          marker = fs.lstatSync(filename, { bigint: true });
        } catch (error) {
          if (error.code === "ENOENT") process.exit(0);
          throw error;
        }
        const hostname = require("node:os").hostname();
        if (!/^[a-f0-9]{12}$/.test(hostname) || !privateMarker(marker)) {
          throw new Error("invalid SSD update startup identity");
        }
        let permit;
        try {
          permit = fs.lstatSync(
            require("node:path").join(
              require("node:path").dirname(filename),
              "ssd-update-start." + hostname + "." + marker.dev + "." + marker.ino
            ), { bigint: true }
          );
        } catch {
          throw new Error("SSD update startup grant missing or inaccessible");
        }
        // This is a shape check only. The supervisor must prove the live
        // host kernel lease after taking the writer fence and before both phases.
        if (!permit.isFile() || permit.isSymbolicLink() ||
            permit.uid !== 0n || permit.gid !== 0n ||
            (permit.mode & 0o7777n) !== 0o644n || permit.nlink !== 1n ||
            permit.size !== 0n) {
          throw new Error("invalid SSD update startup grant");
        }
        process.exit(0);
      }

      const marker = fs.lstatSync(filename);

      if (mode !== "offline-copy-recovery" ||
          !marker.isFile() ||
          marker.isSymbolicLink() ||
          marker.uid !== 0 ||
          marker.gid !== 0 ||
          (marker.mode & 0o7777) !== 0o600 ||
          marker.nlink !== 1) {
        process.exitCode = 1;
      }
    } catch (error) {
      if (error.code !== "ENOENT" ||
          mode !== "normal") {
        process.exitCode = 1;
      }
    }
  ' "$maintenance/maintenance.inhibit" "$maintenance_mode" "$restore_token" || stop

  # Mandatory second admission inside the fenced supervisor.
  export HOMECLOUD_MAINTENANCE_REQUIRED=1
fi

echo 'PASS: HomeCloud startup disk gate'
# Исходный argv сохраняется вне функции: штатные D1 helpers тоже проходят gate.
case "$role" in
  db) exec /usr/local/bin/docker-entrypoint.sh "$@";;
  backend) exec sh docker/entrypoint.sh "$@";;
esac
