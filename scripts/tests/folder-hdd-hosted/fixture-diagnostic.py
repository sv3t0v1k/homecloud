"""Shape-constrained supplemental CI proof; never export source strings or logs."""
import json,os,stat,sys
from pathlib import Path
STAGES = {"setup","actual-folder-selection","accepted-chunk-before-reload","irreversible-publish-proof-on-fixture-hdd","complete"}
import runpy
MARKERS=runpy.run_path(str(Path(__file__).with_name("fixture-staged-runner.py")))["MARKERS"]
SHELL_STEPS=frozenset(MARKERS.values())|{"unknown"}
API_STEPS=frozenset({"unavailable","exited","oom"})
RELAY_STEPS=frozenset({"unavailable","identity","scope","address","network-input","container-input","cli","listen","portfile","unknown"})
def enum_receipt(path, allowed):
    raw=regular(path,40)
    candidate=raw[:-1].decode("ascii",errors="replace") if raw.endswith(b"\n") else ""
    return candidate if candidate in allowed else "unavailable"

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
    phase, stage="unknown","unavailable"
    raw=regular(root/"fixture-stages.receipt",2048)
    if raw.endswith(b"\n"):
        names=raw.decode("ascii",errors="replace").splitlines()
        expected=list(MARKERS.values())
        if names and names==expected[:len(names)]:
            phase=names[-1]
    if phase=="browser":
        try:
            report=json.loads(regular(root/"run/folder-browser-result.json",8192))
            if isinstance(report,dict) and isinstance(report.get("stage"),str) and report["stage"] in STAGES:
                stage=report["stage"]
        except (ValueError,TypeError):
            pass
    return {"phase":"STOP","stage":"fixture","step":phase,"browser":stage,"exit":code,
            "oom":None if after<before or before<0 else after>before,
            "api":enum_receipt(root/"run/api-verdict",API_STEPS),
            "relay":enum_receipt(root/"run/relay-verdict",RELAY_STEPS)}
if __name__=="__main__":
    print(json.dumps(classify(Path("/home/fixture-owner"),*(int(x) for x in sys.argv[1:])),separators=(",",":")))
