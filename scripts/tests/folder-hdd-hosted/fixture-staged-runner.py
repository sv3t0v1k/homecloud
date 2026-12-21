"""Generate explicit phase markers from one exact, unaltered candidate runner."""
import hashlib
from pathlib import Path
import sys
EXACT = "68658751b244ca3775074926a94401ce3372c7767f55eb3d56d2c91a3841b923"
RELPATH = "backend/test/frontend-ssd-browser/run-folder-browser-on-guest.sh"
CHECKOUT = Path("/home/fixture-owner/source")
PROBED = Path("/home/fixture-owner/run-folder-staged.sh")
# Each marker is data-independent, written before the relevant check/command.
# Extra branches preserve original shell exit semantics.
MARKERS = {2: 'started', 7: 'source-env', 11: 'linux-uid', 13: 'source-head', 14: 'source-clean', 16: 'owner-nonce', 17: 'workdir', 20: 'docker-ambient', 21: 'docker-cli', 22: 'docker-socket', 24: 'docker-rootful', 27: 'owned-ext4', 42: 'workspace-create', 48: 'postgres-image-pin', 72: 'fixture-unit', 73: 'build-backend', 75: 'build-frontend', 77: 'built-image-pin', 79: 'extract-ui', 85: 'pull-postgres', 86: 'private-network', 90: 'start-workspaces', 96: 'postgres-parent-owner', 112: 'postgres-start', 122: 'postgres-ready', 129: 'postgres-ext4', 131: 'api-start', 143: 'api-port', 146: 'api-ready', 151: 'private-bootstrap', 158: 'browser', 159: 'browser-receipt'}
CD='cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.."'
TELEMETRY = 'printf "%s\\n" "{step}" >&3'
def compile_runner(source, checkout):
    if hashlib.sha256(source).hexdigest() != EXACT:
        raise ValueError("fixture runner identity differs")
    if CHECKOUT != checkout and not checkout.is_absolute():
        raise ValueError("checkout must be absolute")
    text=source.decode("utf-8").splitlines()
    if len(text)!=159 or text[4]!=CD or text[0]!="#!/usr/bin/env bash":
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
