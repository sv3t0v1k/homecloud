"""Generate explicit phase markers from one exact, unaltered candidate runner."""
import hashlib
from pathlib import Path
import sys
EXACT = "67a050d24ff21fb9eb167c10ccbcaf9dc4d9d69dc9c353714fb6f9412a922c03"
RELPATH = "backend/test/frontend-ssd-browser/run-folder-browser-on-guest.sh"
CHECKOUT = Path("/home/fixture-owner/source")
PROBED = Path("/home/fixture-owner/run-folder-staged.sh")
# Each marker is data-independent, written before the relevant check/command.
# Extra branches preserve original shell exit semantics.
MARKERS = {2: 'started', 7: 'source-env', 11: 'linux-uid', 13: 'source-head', 14: 'source-clean', 16: 'owner-nonce', 17: 'workdir', 20: 'docker-ambient', 21: 'docker-cli', 22: 'docker-socket', 24: 'docker-rootful', 27: 'owned-ext4', 42: 'workspace-create', 48: 'postgres-image-pin', 74: 'fixture-unit', 75: 'build-backend', 78: 'api-image-mode-preflight', 96: 'build-frontend', 98: 'built-image-pin', 100: 'extract-ui', 106: 'pull-postgres', 107: 'private-network', 111: 'start-workspaces', 117: 'postgres-parent-owner', 133: 'postgres-start', 143: 'postgres-ready', 150: 'postgres-ext4', 152: 'api-start', 165: 'api-id', 188: 'api-process', 189: 'api-network-inspect', 190: 'api-container-inspect', 191: 'api-relay-launch', 193: 'api-relay-wait', 199: 'api-port-read', 200: 'api-port-format', 202: 'api-ready', 212: 'private-bootstrap', 219: 'browser', 220: 'browser-receipt'}
CD='cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.."'
TELEMETRY = 'printf "%s\\n" "{step}" >&3'
def compile_runner(source, checkout):
    if hashlib.sha256(source).hexdigest() != EXACT:
        raise ValueError("fixture runner identity differs")
    if CHECKOUT != checkout and not checkout.is_absolute():
        raise ValueError("checkout must be absolute")
    text=source.decode("utf-8").splitlines()
    if len(text)!=220 or text[4]!=CD or text[0]!="#!/usr/bin/env bash":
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
