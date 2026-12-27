"""Independent HTTP/state policy capsule; not wired into the live ingress yet.

The host supplies already verified authority and owns any READY marker. This
module does not verify signatures, inspect Docker, change ports, or grant access.
"""
from dataclasses import dataclass
import base64
import hashlib
import re
from typing import Optional

# Exact browser navigation routes at v1.0.9 (frontend/src/App.tsx). Unknown
# routes, assets, API and downloads must not be rewritten into an HTML body.
DOCUMENT_ROUTE = r'^(?:/|/login/?|/maintenance-admin|/files/?|/files/(?:folders/[^/]+|trash|favorites|search|libraries(?:/[^/]+)?|preview/holidays)/?|/(?:share|library-share)/[^/]+/?)$'
# Respect an explicitly unacceptable HTML media range (q=0). Content
# negotiation never changes the independently allowlisted API/path boundary.
HTML_ACCEPT = r'(?:^|,\s*)text/html(?=\s*(?:;|,|$))(?![^,]*;\s*q\s*=\s*0(?:\.0*)?(?=\s*(?:;|,|$)))'
HEX64 = re.compile(r'[0-9a-f]{64}\Z')
HEX32 = re.compile(r'[0-9a-f]{32}\Z')


def closed_body(method: str, normalized_path: str, accept: str, byte_range: str = '') -> str:
    """Reference model for the same regex and flags rendered into nginx maps."""
    is_document = (
        method in ('GET', 'HEAD')
        and not byte_range
        and re.fullmatch(DOCUMENT_ROUTE, normalized_path) is not None
        and re.search(HTML_ACCEPT, accept, flags=re.IGNORECASE) is not None
    )
    return 'maintenance.html' if is_document else 'maintenance.json'


def render_nginx_contract():
    """Return http-context maps, ordinary-route gate, internal server locations.

    Callers integrate a gate ONLY after public host/ACME/operational restrictions.
    Existing manual-recovery allowlisting and trusted upstream are separate work.
    No request/header interpolation into static file content or filesystem paths.
    """
    maps = f'''map $request_method $hc_maintenance_document_method {{
    default 0;
    GET 1;
    HEAD 1;
}}
map $http_range $hc_maintenance_no_range {{
    default 0;
    "" 1;
}}
map $uri $hc_maintenance_document_route {{
    default 0;
    "~{DOCUMENT_ROUTE}" 1;
}}
map $http_accept $hc_maintenance_accepts_html {{
    default 0;
    "~*{HTML_ACCEPT}" 1;
}}
map "$hc_maintenance_document_method$hc_maintenance_no_range$hc_maintenance_document_route$hc_maintenance_accepts_html" $hc_maintenance_asset {{
    default maintenance.json;
    1111 maintenance.html;
}}
map "$request_method:$uri" $hc_manual_recovery_allowed {{
    default 0;
    "~^POST:/api/v1/auth/(login|logout)$" 1;
    "~^(GET|PUT):/api/v1/admin/site-maintenance$" 1;
}}
'''
    # nginx's dynamic file check misses invalid content by design: READY is a
    # positive marker, in a root-governed per-edge process tmpfs, not user input.
    # Do NOT enable open_file_cache: every request must observe the current gate.
    # Native application 503 stays unmodified because intercept_errors is off.
    gate = '''open_file_cache off;
proxy_intercept_errors off;
error_page 503 =503 /__hc_site_edge__/$hc_maintenance_asset;
if (!-f /run/homecloud-site-edge/READY) { return 503; }
set $hc_manual_gate 1;
if (!-f /run/homecloud-site-manual/OPEN) { set $hc_manual_gate $hc_manual_recovery_allowed; }
if ($hc_manual_gate = 0) { return 503; }
'''
    security = '''    add_header Retry-After 60 always;
    add_header Cache-Control "no-store" always;
    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "no-referrer" always;
    add_header X-Frame-Options "DENY" always;
    add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
    add_header Content-Security-Policy "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" always;
'''
    locations = ''
    for suffix, mime in (('html', 'text/html'), ('json', 'application/json')):
        locations += f'''location = /__hc_site_edge__/maintenance.{suffix} {{
    internal;
    alias /usr/share/homecloud-site-edge/maintenance.{suffix};
    types {{ }}
    default_type {mime};
    charset utf-8;
{security}}}
'''
    return maps, gate, locations


def render_manual_recovery_location(admin_page: bytes):
    """Only a single exact signed inline script, never arbitrary script-src.

    This location is available solely under the verified host READY in the
    manual-closed state; login and admin API authorization are still backend
    JWT/role checks. Automatic outage never reaches any recovery API.
    """
    if type(admin_page) is not bytes or not 0 < len(admin_page) <= 32768:
        raise ValueError('invalid signed maintenance recovery asset')
    scripts=re.findall(br'<script>(.*?)</script>',admin_page,re.S)
    if len(scripts)!=1 or len(re.findall(br'<script(?:\s|>)',admin_page,re.I))!=1:
        raise ValueError('unsupported signed recovery script layout')
    script_hash=base64.b64encode(hashlib.sha256(scripts[0]).digest()).decode('ascii')
    return f'''location = /maintenance-admin {{
    open_file_cache off;
    error_page 503 =503 /__hc_site_edge__/$hc_maintenance_asset;
    if (!-f /run/homecloud-site-edge/READY) {{ return 503; }}
    if (-f /run/homecloud-site-manual/OPEN) {{ return 404; }}
    if ($request_method !~ ^(GET|HEAD)$) {{ return 503; }}
    if ($http_range != "") {{ return 503; }}
    alias /usr/share/homecloud-site-edge/maintenance-admin.html;
    types {{ }}
    default_type text/html;
    charset utf-8;
    add_header Cache-Control "no-store" always;
    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "no-referrer" always;
    add_header X-Frame-Options "DENY" always;
    add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
    add_header Content-Security-Policy "default-src 'none'; script-src 'sha256-{script_hash}'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" always;
}}
'''


PRIVATE_INGRESS_SOCKET = '/run/homecloud-site-private/ingress.sock'

# The only additional accepted location: bounded owner version proof in 1.1.2.
# Keep exact matching so arbitrary fourth upstream routes remain forbidden.
VERSION_PROOF_LOCATION = '''  location ~ "^/api/v1/(?:uploads/version-session|file-versions/[1-9][0-9]*/restore)$" {
    client_max_body_size 64k;
    client_body_timeout 15s;
    proxy_http_version 1.1;
    proxy_read_timeout 930s;
    proxy_send_timeout 30s;
    proxy_ignore_client_abort off;
    proxy_pass http://frontend:80;
    proxy_set_header Host ${PUBLIC_HOST};
    proxy_set_header X-Forwarded-Host ${PUBLIC_HOST};
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Real-IP $remote_addr;
  }
'''


def render_private_transport(legacy_template: str, admin_page: bytes):
    """Derive outer and inner nginx configs from the *verified signed* template.

    This structural transform deliberately accepts the original listener
    and upstream contract plus the exact 1.1.2 owner proof location.
    The host must bind the input bytes to that signed generation before calling it. It does not enroll either container.
    """
    if type(legacy_template) is not str or len(legacy_template) > 65536:
        raise ValueError('unsupported legacy ingress template')
    listens = re.findall(r'\blisten[ \t]+[^;]+;', legacy_template)
    proxies = re.findall(r'\bproxy_pass[ \t]+[^;]+;', legacy_template)
    expected_listens = ['listen 80 default_server;', 'listen 443 ssl default_server;', 'listen 443 ssl;']
    frontend = 'proxy_pass http://frontend:80;'
    version_count = legacy_template.count(VERSION_PROOF_LOCATION)
    expected_proxies = 3 + version_count
    if (version_count not in (0, 1) or listens != expected_listens
            or proxies != [frontend] * expected_proxies
            or legacy_template.count('    ' + frontend) != expected_proxies
            or not legacy_template.rstrip().endswith('}')
            or 'set_real_ip_from' in legacy_template or 'real_ip_header' in legacy_template
            or 'error_page 503' in legacy_template):
        raise ValueError('legacy ingress listener/upstream contract changed')

    maps, gate, locations = render_nginx_contract()
    indented_gate = '\n'.join('    ' + line for line in gate.strip().splitlines())
    outer = legacy_template.replace(
        '    ' + frontend,
        indented_gate + '\n    proxy_pass http://unix:' + PRIVATE_INGRESS_SOCKET + ':;',
    )
    # The final server is the trusted TLS host (the other two are the original
    # HTTP/ACME and unknown-host TLS boundaries). Error assets are internal.
    locations += render_manual_recovery_location(admin_page)
    outer = outer.rstrip()[:-1] + '\n' + '\n'.join('  ' + line for line in locations.strip().splitlines()) + '\n}\n'

    # The inner keeps its existing loopback HTTPS healthcheck, but exposes no
    # network listener to the app network or host. The private socket is shared
    # only by the two qualified containers, in a root-governed directory. The
    # outer overwrites forwarding metadata; only that socket is trusted here.
    inner = legacy_template.replace('listen 80 default_server;', 'listen 127.0.0.1:80 default_server;')
    inner = inner.replace('listen 443 ssl default_server;',
                          'listen 127.0.0.1:443 ssl default_server;\n  listen unix:' + PRIVATE_INGRESS_SOCKET + ' default_server;')
    inner = inner.replace('listen 443 ssl;',
                          'listen 127.0.0.1:443 ssl;\n  listen unix:' + PRIVATE_INGRESS_SOCKET + ';\n'
                          '  set_real_ip_from unix:;\n  real_ip_header X-Forwarded-For;\n  real_ip_recursive off;')
    return maps, outer, inner


def render_edge_main_config():
    """Explicit main config avoids overlapping /var/run→/run tmpfs mounts."""
    return """user nginx;
worker_processes auto;
error_log stderr notice;
pid /run/homecloud-site-edge/nginx.pid;
events { worker_connections 1024; }
http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    access_log off;
    sendfile on;
    keepalive_timeout 65;
    include /etc/nginx/conf.d/*.conf;
}
"""


def render_edge_boot_scripts():
    """Fixed root-only scripts for the exact standalone edge container.

    READY is deliberately ephemeral in root-owned tmpfs. Even the same Docker
    container ID needs a fresh start nonce after a restart. The host checks
    signed generation, exact ownership, actual health and both maintenance
    causes before calling the gate script; nonce checking inside the container
    closes the host-check/exec race. This is not an app/admin command interface.
    """
    common = r'''#!/bin/sh
set -eu
state=/run/homecloud-site-edge
test "$(id -u)" = 0
test -d "$state" && test ! -L "$state"
test "$(stat -c '%u:%g:%a' "$state")" = '0:0:755'
test "$(stat -f -c %T "$state")" = tmpfs
valid_nonce() {
    test "${#1}" = 32 || return 1
    case "$1" in *[!0-9a-f]*) return 1;; esac
}
'''
    startup = common + r'''umask 077
rm -f -- "$state/READY" "$state/START"
nonce=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
valid_nonce "$nonce"
printf '%s\n' "$nonce" > "$state/START"
exec /usr/sbin/nginx -g 'daemon off;'
'''
    control = common + r'''test "$#" -ge 2
operation=$1
expected=$2
valid_nonce "$expected"
test -f "$state/START" && test ! -L "$state/START"
test "$(stat -c '%u:%g:%a' "$state/START")" = '0:0:600'
test "$(cat "$state/START")" = "$expected"
case "$operation" in
    close)
        test "$#" = 2
        rm -f -- "$state/READY"
        test ! -e "$state/READY" && test ! -L "$state/READY"
        ;;
    open)
        test "$#" = 3
        generation=$3
        test "${#generation}" = 64
        case "$generation" in *[!0-9a-f]*) exit 1;; esac
        if test -e "$state/READY" || test -L "$state/READY"; then
            test -f "$state/READY" && test ! -L "$state/READY"
            test "$(stat -c '%u:%g:%a' "$state/READY")" = '0:0:644'
        fi
        umask 077
        temporary=$(mktemp "$state/.READY-XXXXXX")
        trap 'rm -f -- "$temporary"' EXIT
        printf '%s %s\n' "$expected" "$generation" > "$temporary"
        chmod 644 "$temporary"
        mv -f -- "$temporary" "$state/READY"
        ;;
    *) exit 1;;
esac
'''
    return startup, control


@dataclass(frozen=True)
class ReadinessProof:
    manifest: str
    edge_instance: str
    start: str
    private_smoke_ok: bool


def open_permitted(*, host_closed: bool, manual_closed: bool,
                   activation_complete: bool, manifest: str, edge_instance: str,
                   current_start: str, proof: Optional[ReadinessProof]) -> bool:
    """Conservative pure gate decision under already verified host authority.

    Unknown, partial or stale evidence cannot grant readiness. Actual lifecycle
    code must acquire existing operation locks, independently bind signature,
    journal, edge process/start nonce, smoke proof and atomic gate mutation. This
    predicate is not itself authentication or authority to write READY.
    """
    if (host_closed is not False or manual_closed is not False
            or activation_complete is not True or type(proof) is not ReadinessProof):
        return False
    if not all(type(value) is str and pattern.fullmatch(value) for value, pattern in (
        (manifest, HEX64), (edge_instance, HEX64), (current_start, HEX32),
    )):
        return False
    return (proof.private_smoke_ok is True and type(proof.manifest) is str
            and type(proof.edge_instance) is str and type(proof.start) is str
            and proof.manifest == manifest and proof.edge_instance == edge_instance
            and proof.start == current_start)
