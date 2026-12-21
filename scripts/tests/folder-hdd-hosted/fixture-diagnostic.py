"""Shape-constrained supplemental CI proof; never export source strings or logs."""
import json,re,stat,sys
from pathlib import Path
STAGES = {"setup","actual-folder-selection","accepted-chunk-before-reload","irreversible-publish-proof-on-fixture-hdd","complete"}
STEPS = [(15,"source"),(27,"docker-socket"),(42,"owned-ext4"),(49,"workspace-config"),
         (72,"fixture-unit"),(74,"build-backend"),(78,"build-frontend"),(84,"extract-ui"),
         (85,"pull-postgres"),(95,"isolated-runtime-setup"),(105,"postgres-ready"),
         (107,"postgres-ext4"),(119,"api-start"),(121,"api-port"),(127,"api-ready"),
         (134,"private-bootstrap"),(136,"browser")]
def regular(path, cap):
    try:
        info = path.lstat()
        if info.st_size>cap or not stat.S_ISREG(info.st_mode):
            return b""
        return path.read_bytes()
    except OSError:
        return b""
def classify(root, code, before, after):
    phase, stage="unknown","unavailable"
    m=re.fullmatch(rb"(\d{1,3}) (\d{1,3})\n",regular(root/"fixture-shell.receipt",16))
    if m and int(m[2])==code:
        phase=next((name for limit,name in STEPS if 0<int(m[1])<=limit),"unknown")
    if phase=="browser":
        try:
            report=json.loads(regular(root/"run/folder-browser-result.json",8192))
            if isinstance(report,dict) and isinstance(report.get("stage"),str) and report["stage"] in STAGES:
                stage=report["stage"]
        except (ValueError,TypeError):
            pass
    return {"phase":"STOP","stage":"fixture","step":phase,"browser":stage,"exit":code,
            "oom":None if after<before or before<0 else after>before}
if __name__=="__main__":
    print(json.dumps(classify(Path("/home/fixture-owner"),*(int(x) for x in sys.argv[1:])),separators=(",",":")))
