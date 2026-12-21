"""Generate explicit phase markers from one exact, unaltered candidate runner."""
import hashlib
from pathlib import Path
import sys
EXACT = "0ae7daa3c9bb149785fb9c225ddce8e67bf00aa4280abb8e3849a5d34d13a72c"
RELPATH = "backend/test/frontend-ssd-browser/run-folder-browser-on-guest.sh"
CHECKOUT = Path("/home/fixture-owner/source")
PROBED = Path("/home/fixture-owner/run-folder-staged.sh")
# Each marker is data-independent, written before the relevant check/command.
# Extra branches preserve original shell exit semantics.
MARKERS = {2: 'started', 7: 'source-env', 11: 'linux-uid', 13: 'source-head', 14: 'source-clean', 16: 'owner-nonce', 17: 'workdir', 20: 'docker-ambient', 21: 'docker-cli', 22: 'docker-socket', 24: 'docker-rootful', 27: 'owned-ext4', 42: 'workspace-create', 48: 'postgres-image-pin', 74: 'fixture-unit', 75: 'build-backend', 77: 'build-frontend', 79: 'built-image-pin', 81: 'extract-ui', 87: 'pull-postgres', 88: 'private-network', 92: 'start-workspaces', 98: 'postgres-parent-owner', 114: 'postgres-start', 124: 'postgres-ready', 131: 'postgres-ext4', 133: 'api-start', 146: 'api-id', 159: 'api-process', 160: 'api-network-inspect', 161: 'api-container-inspect', 162: 'api-relay-launch', 164: 'api-relay-wait', 170: 'api-port-read', 171: 'api-port-format', 173: 'api-ready', 179: 'private-bootstrap', 186: 'browser', 187: 'browser-receipt'}
CD='cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.."'
TELEMETRY = 'printf "%s\\n" "{step}" >&3'
def compile_runner(source, checkout):
    if hashlib.sha256(source).hexdigest() != EXACT:
        raise ValueError("fixture runner identity differs")
    if CHECKOUT != checkout and not checkout.is_absolute():
        raise ValueError("checkout must be absolute")
    text=source.decode("utf-8").splitlines()
    if len(text)!=187 or text[4]!=CD or text[0]!="#!/usr/bin/env bash":
        raise ValueError("exact fixture line contract differs")
    import shlex
    text[4]="cd -- "+shlex.quote(str(checkout))
    out=[]
    for number,line in enumerate(text,1):
        if number in MARKERS:
            out.append(TELEMETRY.format(step=MARKERS[number]))
        out.append(line)
    return "\n".join(out)+"\n"
if __name__=="__main__":
    with PROBED.open("x") as target:
        target.write(compile_runner((CHECKOUT/RELPATH).read_bytes(),CHECKOUT))
