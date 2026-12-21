"""Shape-constrained supplemental CI proof; never export source strings or logs."""
import json,os,stat,sys
from pathlib import Path
STAGES = {"setup","actual-folder-selection","accepted-chunk-before-reload","irreversible-publish-proof-on-fixture-hdd","post-proof-assertions","ui-completion","complete"}
import runpy
MARKERS=runpy.run_path(str(Path(__file__).with_name("fixture-staged-runner.py")))["MARKERS"]
SHELL_STEPS=frozenset(MARKERS.values())|{"unknown"}
API_STEPS=frozenset({"unavailable","exited","oom"})
RELAY_STEPS=frozenset({"unavailable","identity","scope","address","network-input","container-input","cli","listen","portfile","unknown"})
def enum_receipt(path, allowed):
    raw=regular(path,40)
    candidate=raw[:-1].decode("ascii",errors="replace") if raw.endswith(b"\n") else ""
    return candidate if candidate in allowed else "unavailable"

BOOT_PHASES=frozenset(['dependencies', 'environment', 'guard', 'listen', 'migration-apply', 'migration-close', 'migration-connect', 'migration-load', 'mount-layout', 'nest-create', 'nest-load', 'nest-middleware', 'nest-routes', 'nest-schema', 'nest-validation', 'pg-connect', 'pg-schema', 'ready', 'ssd-layout', 'ssd-mapping'])
BOOT_ERRORS=frozenset(['23505', '28P01', '3D000', '3F000', '42501', '42703', '42P01', '55000', 'EACCES', 'EADDRINUSE', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EEXIST', 'EINVAL', 'ELOOP', 'ENOENT', 'ENOTFOUND', 'EPERM', 'EROFS', 'ERR_ASSERTION', 'ERR_DLOPEN_FAILED', 'ETIMEDOUT', 'MODULE_NOT_FOUND', 'other', 'pending'])
def valid_bootstrap(value):
    if not isinstance(value,str): return False
    if value=="unavailable": return True
    phase,sep,error=value.partition(":")
    return bool(sep) and phase in BOOT_PHASES and error in BOOT_ERRORS
def bootstrap_receipt(path):
    raw=regular(path,64)
    value=raw[:-1].decode("ascii",errors="replace") if raw.endswith(b"\n") else ""
    return value if valid_bootstrap(value) else "unavailable"
def api_exit_receipt(path):
    raw=regular(path,4)
    if not raw.endswith(b"\n") or not raw[:-1].isdigit(): return None
    value=int(raw)
    return value if 0<=value<=255 else None
PROOF_REASONS=frozenset({"not-started","await-transfer","await-completion-ack","proof-invalid","proof-inventory",
    "proof-receipts","proof-ssd","proof-hdd","proof-http","proof-verified","count-shape","duplicate","route-denied",
    "unexpected-upstream","upstream-fetch","chunk-index","confirmed-chunk-resent"})
UPSTREAM_ROUTES=frozenset({"root-mkdir","primary-session","primary-complete"})
def valid_upstream(value):
    return value is None or (type(value) is dict and set(value)=={"route","status"}
        and isinstance(value["route"],str) and value["route"] in UPSTREAM_ROUTES
        and (value["status"] is None or (type(value["status"]) is int and 100<=value["status"]<=599)))
def valid_timing(value):
    return value is None or (type(value) is dict and set(value)=={"elapsedSec","quietSec","stop","chunks"}
         and isinstance(value["stop"],str) and value["stop"] in {"none","deadline","no-progress"}
         and type(value["chunks"]) is int and 0<=value["chunks"]<=1000
         and type(value["elapsedSec"]) is int and 0<=value["elapsedSec"]<=1000
         and type(value["quietSec"]) is int and 0<=value["quietSec"]<=value["elapsedSec"])
def valid_proof(value):
    return value is None or (type(value) is dict and set(value)=={"reason","files","sessions","acks"}
         and isinstance(value["reason"],str) and value["reason"] in PROOF_REASONS
         and all(type(value[key]) is int and 0<=value[key]<=1000 for key in ("files","sessions","acks")))
def regular(path, cap):
    try:
        # Atomic final-component nofollow; nonblocking open never waits on
        # a substituted fifo. Inspect and read only this descriptor.
        fd=os.open(path, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC)
        try:
            info=os.fstat(fd)
            if info.st_size>cap or not stat.S_ISREG(info.st_mode):
                return b""
            with os.fdopen(os.dup(fd),"rb") as stream:
                raw=stream.read(cap+1)
            return raw if len(raw)<=cap else b""
        finally:
            os.close(fd)
    except OSError:
        return b""
def classify(root, code, before, after):
    phase, stage, proof, upstream, timing="unknown","unavailable",None,None,None
    raw=regular(root/"fixture-stages.receipt",2048)
    if raw.endswith(b"\n"):
        names=raw.decode("ascii",errors="replace").splitlines()
        expected=list(MARKERS.values())
        if names and names==expected[:len(names)]:
            phase=names[-1]
    if phase in {"browser","browser-receipt"}:
        try:
            report=json.loads(regular(root/"run/folder-browser-result.json",8192))
            if isinstance(report,dict) and isinstance(report.get("stage"),str) and report["stage"] in STAGES:
                stage=report["stage"]
                if valid_proof(report.get("proof")): proof=report.get("proof")
                if valid_upstream(report.get("upstream")): upstream=report.get("upstream")
                if valid_timing(report.get("timing")): timing=report.get("timing")
        except (ValueError,TypeError):
            pass
    return {"phase":"STOP","stage":"fixture","step":phase,"browser":stage,"exit":code,
            "oom":None if after<before or before<0 else after>before,
            "api":enum_receipt(root/"run/api-verdict",API_STEPS),
            "relay":enum_receipt(root/"run/relay-verdict",RELAY_STEPS),
            "bootstrap":bootstrap_receipt(root/"run/api-bootstrap-verdict"),
            "apiExit":api_exit_receipt(root/"run/api-exit"),"proof":proof,"upstream":upstream,"timing":timing}
if __name__=="__main__":
    print(json.dumps(classify(Path("/home/fixture-owner"),*(int(x) for x in sys.argv[1:])),separators=(",",":")))
