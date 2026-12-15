#!/bin/sh
# HomeCloud user installer — bootstrap оркестратор.
# Запуск из checkout репозитория root-ом. Фазы: probe -> вопросы -> generate ->
# pull -> preflight -> start -> bootstrap обновлений -> systemd -> summary.
# Fail-closed: любая фаза падает — STOP (bootstrap/systemd — предупреждение,
# сервер уже работает; команды повтора печатаются).
set -eu

fail() { echo "STOP install: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail 'запускайте от root (sudo)'
command -v python3 >/dev/null 2>&1 || fail 'нужен python3'
command -v openssl >/dev/null 2>&1 || fail 'нужен openssl'

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || fail
project_root=$(CDPATH= cd -- "$script_dir/../.." && pwd -P) || fail
installer_dir="$script_dir"

MODE=interactive
INSTALL_ROOT=/opt/homecloud
PROJECT_NAME=homecloud-user
CHANNEL=release
CHANNEL_GIVEN=0
START=1
ANSWERS_OVERRIDE=''
IMAGES=''
SIGNED=0
UPLOAD_SSD_MODE=off

signed_installation() {
  [ "$CHANNEL" = release ] || [ -e "$project_root/.homecloud-release" ] || [ -L "$project_root/.homecloud-release" ]
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --defaults) MODE=defaults;;
    --interactive) MODE=interactive;;
    --root) INSTALL_ROOT=${2:?}; shift;;
    --name) PROJECT_NAME=${2:?}; shift;;
    --channel) CHANNEL=${2:?}; CHANNEL_GIVEN=1; shift;;
    --answers) ANSWERS_OVERRIDE=${2:?}; shift;;
    --images) IMAGES=${2:?}; shift;;
    --no-start) START=0;;
    --check-upload-ssd|--enable-upload-ssd)
      [ "$UPLOAD_SSD_MODE" = off ] || fail "повтор или конфликт $1"
      [ "$#" -ge 6 ] || fail "$1 MOUNT UUID SERIAL MIN_BYTES MIN_INODES"
      for option in "$2" "$3" "$4" "$5" "$6"; do
        case "$option" in ''|--*) fail "некорректные параметры $1";; esac
      done
      case "$1" in --check-upload-ssd) UPLOAD_SSD_MODE=check;; *) UPLOAD_SSD_MODE=enable;; esac
      upload_mount=$2 upload_uuid=$3 upload_serial=$4 upload_bytes=$5 upload_inodes=$6
      shift 5;;
    *) fail "неизвестный аргумент: $1";;
  esac
  shift
done

case "$INSTALL_ROOT" in
  /*) ;;
  *) fail '--root: абсолютный путь';;
esac
case "$PROJECT_NAME" in
  *[!a-z0-9-]*|'') fail '--name: строчные латинские буквы, цифры и дефис';;
esac
case "$CHANNEL" in
  release|test) ;;
  *) fail '--channel: release или test';;
esac

work=$(mktemp -d /tmp/homecloud-install.XXXXXX) || fail
chmod 700 "$work" || fail
trap 'rm -rf "$work"' EXIT

clean_path=/usr/sbin:/usr/bin:/sbin:/bin
py() { env -i HOME=/root PATH="$clean_path" /usr/bin/python3 -I -B "$@"; }

say() { printf '%s\n' "$*"; }

HAVE_TTY=0
if ( : </dev/tty ) 2>/dev/null; then
  HAVE_TTY=1
fi
if [ "$START" = 1 ] && [ "$HAVE_TTY" = 0 ]; then
  fail 'для создания первого администратора нужен интерактивный терминал'
fi

ask() {
  # ask <prompt> <default>; печатает default в квадратных скобках.
  prompt=$1; default=$2
  if [ "$MODE" = defaults ] || [ "$HAVE_TTY" = 0 ]; then
    printf '%s\n' "$default"; return 0
  fi
  printf '%s [%s]: ' "$prompt" "$default" >&2
  IFS= read -r reply </dev/tty || fail 'ввод прерван'
  [ -n "$reply" ] && printf '%s\n' "$reply" || printf '%s\n' "$default"
}

ask_port() {
  while :; do
    value=$(ask "$1" "$2") || return 1
    if normalized=$(py -c '
import re, sys
value = sys.argv[1]
if not re.fullmatch(r"[0-9]{1,5}", value):
    sys.exit(1)
number = int(value)
if not 1 <= number <= 65535:
    sys.exit(1)
print(number)
' "$value"); then
      if [ "$normalized" != "$3" ]; then
        printf '%s\n' "$normalized"
        return 0
      fi
    fi
    printf '%s\n' 'Нужен свободный номер порта от 1 до 65535; HTTP и HTTPS должны различаться.' >&2
    [ "$MODE" != defaults ] && [ "$HAVE_TTY" = 1 ] ||
      fail 'некорректный порт'
  done
}

# --- Фаза 1: probe -----------------------------------------------------------
say '==> Проверяю среду (только чтение)'
py "$installer_dir/probe.py" --output "$work/probe.json" || fail 'probe не пройден'
warnings=$(py -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["warnings"]))' "$work/probe.json")
[ "$warnings" = 0 ] || say "    предупреждений: $warnings (см. probe.json при отладке)"

arch=$(py -c 'import json,sys; print(json.load(open(sys.argv[1]))["system"]["arch"])' "$work/probe.json")
[ "$arch" = x86_64 ] || fail "архитектура $arch не квалифицирована (нужна x86_64)"

docker_ok=$(py -c 'import json,sys; d=json.load(open(sys.argv[1]))["docker"]; print("yes" if d["present"] and d["compose_version"] else "no")' "$work/probe.json")
[ "$docker_ok" = yes ] || fail 'нужен работающий Docker с плагином compose'

# --- Умолчания из probe -------------------------------------------------------
primary_ip=$(py -c 'import json,sys; print(json.load(open(sys.argv[1]))["network"]["primary_ip"] or "")' "$work/probe.json")
[ -n "$primary_ip" ] || [ -n "$ANSWERS_OVERRIDE" ] ||
  fail 'не удалось определить адрес интерфейса для ingress; проверьте маршрут и адрес сервера'
busy=$(py -c 'import json,sys; print(",".join(map(str,json.load(open(sys.argv[1]))["network"]["listening_tcp_ports"])))' "$work/probe.json")
port_free() { case ",$busy," in *,"$1",*) return 1;; *) return 0;; esac; }
default_https=443; port_free 443 || default_https=8443
default_http=80;  port_free 80  || default_http=8080

# UUID/mount/serial корневого раздела и подходящего раздела под хранилище.
root_uuid=$(py -c 'import json,sys; m=json.load(open(sys.argv[1]))["mounts"]; print(next((r["uuid"] for r in m if r["target"]=="/" and r.get("uuid")), ""))' "$work/probe.json")
mount_serial() {
  py - "$1" "$work/probe.json" <<'PY'
import json, sys
probe = json.load(open(sys.argv[2]))
want = sys.argv[1]
print(next((r.get('serial') or '' for r in probe['mounts'] if r['target'] == want), ''))
PY
}
default_storage_mount=$(py - "$INSTALL_ROOT" "$work/probe.json" <<'PY'
import json, sys
probe = json.load(open(sys.argv[2]))
target = sys.argv[1] + '/data/storage'
best = ''
for row in probe['mounts']:
    mount = row.get('target') or ''
    if mount == '/':
        continue
    if target.startswith(mount.rstrip('/') + '/') and len(mount) > len(best):
        best = mount
print(best)
PY
) || fail
default_storage_uuid=''
if [ -n "$default_storage_mount" ]; then
  default_storage_uuid=$(py - "$default_storage_mount" "$work/probe.json" <<'PY'
import json, sys
probe = json.load(open(sys.argv[2]))
want = sys.argv[1]
print(next((r['uuid'] for r in probe['mounts'] if r['target'] == want and r.get('uuid')), ''))
PY
) || fail
fi

# --- Фаза 2: вопросы ---------------------------------------------------------
if [ -n "$ANSWERS_OVERRIDE" ]; then
  cp "$ANSWERS_OVERRIDE" "$work/answers.json"

  answers_channel=$(py -c '
import json
import sys

answers = json.load(open(sys.argv[1]))
channel = answers.get("update_channel")
if channel not in ("release", "test"):
    sys.exit("answers: update_channel должен быть release или test")
print(channel)
' "$work/answers.json") || fail 'неверный канал в answers'

  if [ "$CHANNEL_GIVEN" = 1 ] && [ "$CHANNEL" != "$answers_channel" ]; then
    fail '--channel противоречит update_channel в answers'
  fi

  CHANNEL=$answers_channel

  if signed_installation && [ -n "$IMAGES" ]; then
    fail '--images разрешён только для неподписанного тестового запуска'
  fi
else
  say '==> Параметры установки (Enter — принять предложенное)'
  public_host=$(ask 'Адрес сервера (домен или IP)' "$primary_ip")
  https_port=$(ask_port 'HTTPS порт' "$default_https" '')
  http_port=$(ask_port 'HTTP порт' "$default_http" "$https_port")
  db_dir=$(ask 'Каталог базы данных' "$INSTALL_ROOT/postgres")
  storage_dir=$(ask 'Каталог файлов' "$INSTALL_ROOT/data/storage")
  storage_mount=$(ask 'Mountpoint раздела с файлами' "$default_storage_mount")
  storage_uuid=$(ask 'UUID раздела с файлами' "$default_storage_uuid")
  db_uuid="$root_uuid"
  if [ "$CHANNEL_GIVEN" = 0 ]; then
    CHANNEL=$(ask 'Канал обновлений (release — стабильные, test — тестовые)' 'release')
    case "$CHANNEL" in
      release|test) ;;
      *) fail 'канал обновлений: release или test';;
    esac
  fi
  separate_db=$(ask 'База данных на отдельном диске? (y/N)' 'N') ||
    fail 'ввод прерван'
  if [ "$separate_db" = y ]; then
    db_mount=$(ask 'Mountpoint раздела базы' '')
    db_uuid=$(ask 'UUID раздела базы' '')
    db_serial=$(mount_serial "$db_mount")
    layout_mode=two-disk
  else
    db_mount=''
    db_serial=$(mount_serial "/")
    layout_mode=system-root
  fi
  storage_serial=$(mount_serial "$storage_mount")
  if signed_installation; then
    [ -z "$IMAGES" ] || fail '--images разрешён только для неподписанного тестового запуска'

    py "$installer_dir/bootstrap.py" verify-local \
      --repo-dir "$project_root" --channel "$CHANNEL" > "$work/release-info.json" \
      || fail 'подписанное доказательство RELEASE не подтверждено'

    backend_image=$(py -c 'import json,sys
print(json.load(open(sys.argv[1]))["images"]["backend"])' \
      "$work/release-info.json") || fail 'нет подписанного backend'

    frontend_image=$(py -c 'import json,sys
print(json.load(open(sys.argv[1]))["images"]["frontend"])' \
      "$work/release-info.json") || fail 'нет подписанного frontend'

  elif [ -z "$IMAGES" ]; then
    backend_image=$(ask 'Образ backend (registry/image:tag@digest)' '')
    frontend_image=$(ask 'Образ frontend (registry/image:tag@digest)' '')
  else
    case "$IMAGES" in *,*) ;; *) fail '--images: backend,frontend';;
    esac
    backend_image=${IMAGES%%,*}
    frontend_image=${IMAGES#*,}
  fi
  [ -n "$backend_image" ] || fail 'образ backend обязателен (RELEASE_BACKEND_IMAGE)'
  [ -n "$frontend_image" ] || fail 'образ frontend обязателен (RELEASE_FRONTEND_IMAGE)'
  [ -n "$storage_uuid" ] || fail 'не удалось определить UUID раздела с файлами; задайте явно'
  [ -n "$storage_mount" ] || fail 'не удалось определить mountpoint раздела; задайте явно'
  [ -n "$storage_serial" ] || fail 'не удалось определить serial диска с файлами (probe)'
  [ -n "$db_uuid" ] || fail 'не удалось определить UUID раздела базы; задайте явно'
  [ -n "$db_serial" ] || fail 'не удалось определить serial диска базы (probe)'

  py - "$PROJECT_NAME" "$project_root" "$public_host" "$primary_ip" "$http_port" "$https_port" \
     "$db_dir" "$storage_dir" "$storage_uuid" "$storage_mount" \
     "$backend_image" "$frontend_image" "$INSTALL_ROOT" \
     "$layout_mode" "$db_uuid" "$db_mount" "$CHANNEL" \
     "$db_serial" "$storage_serial" > "$work/answers.json" <<'PY'
import json, sys
(name, project_root, host, bind_ip, http, https, db_dir, storage_dir,
 storage_uuid, storage_mount, backend, frontend, root,
 layout_mode, db_uuid, db_mount, channel,
 db_serial, storage_serial) = sys.argv[1:20]
layout = {'mode': layout_mode,
          'db_dir': db_dir, 'storage_dir': storage_dir,
          'storage_uuid': storage_uuid, 'storage_mount': storage_mount,
          'db_uuid': db_uuid,
          'db_serial': db_serial, 'storage_serial': storage_serial}
if layout_mode == 'two-disk':
    layout['db_mount'] = db_mount
answers = {
    'project_name': name, 'project_root': project_root,
    'public_host': host, 'public_bind_ip': bind_ip,
    'http_port': int(http), 'https_port': int(https),
    'layout': layout,
    'backend_image': backend, 'frontend_image': frontend,
    'postgres_uid': 70, 'postgres_gid': 70,
    'backend_uid': 1001, 'backend_gid': 65533,
    'install_root': root,
    'tls_cert_dir': root + '/.runtime/tls',
    'acme_webroot_dir': root + '/.runtime/acme',
    'ingress_subnet': '172.29.0.0/24', 'ingress_proxy_ip': '172.29.0.10',
    'backend_proxy_subnet': '172.30.0.0/24', 'frontend_proxy_ip': '172.30.0.10',
    'update_channel': channel,
}
json.dump(answers, sys.stdout, ensure_ascii=False, indent=2)
PY
fi

# --- Необязательный буфер загрузок --------------------------------------------
choose_upload_ssd() {
  [ "$UPLOAD_SSD_MODE" = off ] && [ "$MODE" = interactive ] &&
    [ "$HAVE_TTY" = 1 ] && [ -z "$ANSWERS_OVERRIDE" ] || return 0
  choice=$(ask 'Включить SSD-буфер загрузок на отдельном томе? (y/N)' 'N') || fail 'ввод прерван'
  case "$choice" in
    N|n) return 0;;
    Y|y) ;;
    *) fail 'выбор SSD: y или N';;
  esac
  upload_mount=$(ask 'Mountpoint SSD-буфера' '') || fail 'ввод прерван'
  upload_uuid=$(ask 'UUID тома SSD-буфера' '') || fail 'ввод прерван'
  upload_serial=$(ask 'Serial физического SSD' '') || fail 'ввод прерван'
  upload_bytes=$(ask 'Минимум свободных байт SSD' '10737418240') || fail 'ввод прерван'
  upload_inodes=$(ask 'Минимум свободных inode SSD' '10000') || fail 'ввод прерван'
  for option in "$upload_mount" "$upload_uuid" "$upload_serial" "$upload_bytes" "$upload_inodes"; do
    case "$option" in ''|--*) fail 'неполные параметры SSD';; esac
  done
  UPLOAD_SSD_MODE=enable
}
choose_upload_ssd

if [ "$START" = 1 ]; then
  say '==> Создание первого администратора'
  while :; do
    printf 'Email администратора: ' >&2
    IFS= read -r admin_email </dev/tty || fail 'ввод прерван'
    printf 'Имя администратора [Administrator]: ' >&2
    IFS= read -r admin_name </dev/tty || fail 'ввод прерван'
    admin_name=${admin_name:-Administrator}
    if py -c '
import re, sys
email, name = sys.argv[1:]
if not (len(email) <= 255
        and re.fullmatch(r"[^\s@]+@[^\s@]+", email)
        and 1 <= len(name.strip()) <= 100):
    sys.exit(1)
' "$admin_email" "$admin_name"; then
      break
    fi
    say 'Некорректный email или имя администратора.'
  done
  say 'Пароль будет запрошен защищённым bootstrap CLI после подготовки базы.'
fi

# --- Фаза 3: генерация -------------------------------------------------------
if signed_installation; then SIGNED=1; fi
say '==> Генерирую конфигурацию (секреты, /etc/homecloud, worker обновлений, TLS)'
set --
case "$UPLOAD_SSD_MODE" in
  check) set -- --check-upload-ssd "$upload_mount" "$upload_uuid" "$upload_serial" "$upload_bytes" "$upload_inodes";;
  enable) set -- --enable-upload-ssd "$upload_mount" "$upload_uuid" "$upload_serial" "$upload_bytes" "$upload_inodes";;
  off) ;;
  *) fail 'неизвестный режим SSD';;
esac
py "$installer_dir/generate.py" --answers "$work/answers.json" --mode apply "$@" || fail 'генерация отклонена'

compose() {
  env -i HOME=/root PATH="$clean_path" \
    docker --config /etc/homecloud/docker \
    --host unix:///var/run/docker.sock \
    compose --project-directory "$project_root" \
    --env-file /etc/homecloud/runtime.env "$@"
}

compose_release() {
  if [ "$UPLOAD_SSD_MODE" = enable ]; then
    set -- -f /etc/homecloud/upload-ssd.compose.json "$@"
  fi
  if [ "$SIGNED" = 1 ]; then
    compose -f "$project_root/docker-compose.yml" \
            -f "$project_root/docker-compose.production.yml" \
            -f "$project_root/docker-compose.production-updates.yml" "$@"
  else
    compose -f "$project_root/docker-compose.yml" \
            -f "$project_root/docker-compose.production.yml" "$@"
  fi
}

# --- Фаза 4: образы (preflight требует локальные linux/amd64 образы) ----------
say '==> Скачиваю образы'
compose_release pull || fail 'не удалось скачать образы'

# --- Фаза 5: preflight (тот же конвейер, что и в runbook) ---------------------
say '==> Выполняю preflight'
if [ "$SIGNED" = 1 ]; then
  (cd "$project_root" && py deploy/linux/preflight.py --user-installer \
    --inventory /etc/homecloud/host-disks.json \
    --env-file /etc/homecloud/runtime.env \
    --updates "$project_root/docker-compose.production-updates.yml") || fail 'preflight отказал'
else
  (cd "$project_root" && py deploy/linux/preflight.py --user-installer \
    --inventory /etc/homecloud/host-disks.json \
    --env-file /etc/homecloud/runtime.env) || fail 'preflight отказал'
fi

create_owner() {
  # The existing CLI owns password input, confirmation and hashing.
  # Do not capture or pass passwords through shell variables or files.
  compose_release run --rm --no-deps backend \
    node dist/users/admin-bootstrap-cli.js bootstrap create \
    --email "$admin_email" --name "$admin_name" \
    </dev/tty >/dev/tty 2>/dev/tty
}

bind_owner() {
  py -c '
import runpy, sys
try:
    module = runpy.run_path(sys.argv[1])
    module["bind_update_owner"](sys.argv[2])
except Exception:
    sys.exit("STOP: update owner binding refused")
' "$installer_dir/generate.py" "$1"
}

provision_owner() {
  say '==> Подготавливаю PostgreSQL и схему backend'
  compose_release up -d --no-build --wait --wait-timeout 180 backend ||
    fail 'подготовка backend отклонена'

  compose_release stop backend || fail 'не удалось остановить backend'

  create_owner || fail 'создание первого администратора отклонено'

  owner_id=$(compose_release exec -T db sh -ec \
    'exec psql -X -v ON_ERROR_STOP=1 -At -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT id FROM public.users
WHERE "isActive" = TRUE AND role = 'ADMIN'
  AND (SELECT count(*) FROM public.users) = 1;
SQL
  ) || fail 'не удалось подтвердить первого администратора'

  bind_owner "$owner_id" || fail 'привязка владельца обновлений отклонена'
  say '    первый администратор создан, доступ к обновлениям настроен'
}

# --- Фаза 6: старт ------------------------------------------------------------
if [ "$START" = 1 ]; then
  provision_owner
  say '==> Запускаю'
  compose_release up -d --no-build --wait --wait-timeout 180 || fail 'запуск отклонён'
fi

# --- Фаза 7: bootstrap обновлений и systemd -----------------------------------
if [ "$START" = 1 ] && [ "$SIGNED" = 1 ]; then
  bootstrap_mode=bootstrap
  arm_updates=1
  if [ "$UPLOAD_SSD_MODE" = enable ]; then
    if [ "$CHANNEL" = test ]; then
      bootstrap_mode=bootstrap-ssd-test
      # TEST storage setup is only armed after the signed worker verified
      # the active generation, physical layout contract and live services.
      arm_updates=0
    else
      bootstrap_mode=disabled
      arm_updates=0
      say '    SSD ON: самообновление RELEASE пока не активировано.'
    fi
  fi
  if [ "$bootstrap_mode" != disabled ]; then
    say '==> Привязываю установленный релиз (bootstrap обновлений)'
    if py /usr/local/sbin/homecloud-user-update "$bootstrap_mode"; then
      say '    installed-lock привязан к текущему релизу'
      arm_updates=1
    else
      say '    предупреждение: bootstrap не выполнен — сервер работает, но'
      say '    кнопка обновления не активна. Повторите позже:'
      say "    sudo /usr/local/sbin/homecloud-user-update $bootstrap_mode"
    fi
  fi
  if [ "$arm_updates" = 1 ]; then
    say '==> Включаю службы обновлений'
    if systemctl daemon-reload && \
       systemctl enable --now homecloud-user-update.path && \
       systemctl enable --now homecloud-user-update-archive.timer; then
      say '    homecloud-user-update.path + archive.timer активны'
    else
      say '    предупреждение: systemd-юниты не включены — сервер работает, но'
      say '    самообновление не активно. Включите вручную:'
      say '    sudo systemctl enable --now homecloud-user-update.path homecloud-user-update-archive.timer'
    fi
  fi
fi

# --- Фаза 8: сводка -----------------------------------------------------------
https_port=$(py -c 'import json,sys; print(json.load(open(sys.argv[1]))["https_port"])' "$work/answers.json")
host=$(py -c 'import json,sys; print(json.load(open(sys.argv[1]))["public_host"])' "$work/answers.json")
say ''
say 'Готово.'
say "  Веб-интерфейс:  https://$host:$https_port"
if [ "$UPLOAD_SSD_MODE" = enable ]; then
  say '  SSD-буфер:     включён; override /etc/homecloud/upload-ssd.compose.json'
  if [ "$SIGNED" = 1 ]; then
    say "  Статус:         sudo docker --config /etc/homecloud/docker --host unix:///var/run/docker.sock compose --project-directory '$project_root' --env-file /etc/homecloud/runtime.env -f '$project_root/docker-compose.yml' -f '$project_root/docker-compose.production.yml' -f '$project_root/docker-compose.production-updates.yml' -f /etc/homecloud/upload-ssd.compose.json ps"
  else
    say "  Статус:         sudo docker --config /etc/homecloud/docker --host unix:///var/run/docker.sock compose --project-directory '$project_root' --env-file /etc/homecloud/runtime.env -f '$project_root/docker-compose.yml' -f '$project_root/docker-compose.production.yml' -f /etc/homecloud/upload-ssd.compose.json ps"
  fi
else
  say '  SSD-буфер:     выключен'
  say '  Статус:         docker compose -f docker-compose.yml -f docker-compose.production.yml ps'
fi
say '  Секреты:        /etc/homecloud/runtime.env (root-only)'
if [ -z "$ANSWERS_OVERRIDE" ]; then
  say "  Канал обновлений: $CHANNEL"
fi
if [ "$START" = 1 ]; then
  say "  Первый вход:    $admin_email"
  say '  Используйте пароль, заданный при создании администратора.'
  if [ "$UPLOAD_SSD_MODE" != enable ]; then
    say '  Доступ к разделу обновлений настроен для владельца.'
  fi
  if [ "$SIGNED" = 0 ]; then
    say '  Для неподписанной установки самообновление отключено.'
  fi
fi
