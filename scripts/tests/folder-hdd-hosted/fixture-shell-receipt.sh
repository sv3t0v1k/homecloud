# Loaded only by the exact v3 guest runner as its explicit fresh BASH_ENV.
# Never add shell tracing or preserve command lines.
if [[ "$0" == /home/fixture-owner/source/backend/test/frontend-ssd-browser/run-folder-browser-on-guest.sh &&
      "${HC_FIXTURE_DIAG_FILE:-}" == /home/fixture-owner/fixture-shell.receipt ]]; then
  trap 'rc=$? line=$LINENO; if [[ $line =~ ^[0-9]{1,3}$ && $rc =~ ^[0-9]{1,3}$ ]]; then ( set -o noclobber; printf "%s %s\n" "$line" "$rc" > "$HC_FIXTURE_DIAG_FILE" ) 2>/dev/null || :; fi; exit "$rc"' ERR
fi
