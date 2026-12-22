#!/usr/bin/env python3
"""Keep one guarded supervisor between GitHub job steps; no service, API write or SSH."""
import importlib.util, json, os, re, secrets, signal, stat, subprocess, sys, time
from pathlib import Path
HERE=Path(__file__).resolve().parent
S=importlib.util.spec_from_file_location("signed_outer",HERE/"signed-guest-host.py")
outer=importlib.util.module_from_spec(S);S.loader.exec_module(outer)

def ck(test,err):
    if not test:raise ValueError(err)

def location(env):
    run=env.get("GITHUB_RUN_ID","");attempt=env.get("GITHUB_RUN_ATTEMPT","")
    ck(re.fullmatch(r"[1-9][0-9]{0,20}",run) and re.fullmatch(r"[1-9][0-9]{0,6}",attempt),"invalid run")
    return Path(env["RUNNER_TEMP"]).resolve(strict=True)/("hc-signed-job-"+run+"-"+attempt)

def trusted(d):
    info=d.lstat();ck(stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid() and stat.S_IMODE(info.st_mode)==0o700,"wrong job directory")

def atomic(d,name,text):
    tmp=d/(name+"."+secrets.token_hex(6))
    with tmp.open("x",encoding="ascii") as f:f.write(text)
    os.replace(tmp,d/name)

def proc_start(pid):
    # /proc stat starts with "(comm)" which may contain spaces.
    fields=Path("/proc",str(pid),"stat").read_text().rsplit(")",1)[1].split()
    return fields[19]

def alive(pid,stamp):
    try:return proc_start(pid)==stamp
    except (OSError,ValueError,IndexError):return False

def child_matches(d,pid,tok):
    row=json.loads((d/"identity").read_text())
    ck(set(row)=={"pid","start","file","token"} and row["pid"]==pid and row["file"]==str(Path(__file__).resolve())
       and tok==row["token"],"not this supervisor")
    if not alive(pid,row["start"]):return False
    args=Path("/proc",str(pid),"cmdline").read_bytes().split(b"\0")
    ck(args[2:6]==[os.fsencode(row["file"]),b"child",os.fsencode(os.environ["HC_GUEST_INTENT"]),os.fsencode(tok)],"unexpected supervisor identity")
    return True

def launch(d,mode):
    d.mkdir(mode=0o700,exist_ok=False);tok=secrets.token_hex(16)
    with (d/"out").open("xb",buffering=0) as f:
        p=subprocess.Popen([sys.executable,"-IB",str(Path(__file__).resolve()),"child",mode,tok],
                            stdin=subprocess.DEVNULL,stdout=f,stderr=subprocess.STDOUT,start_new_session=True)
    atomic(d,"identity",json.dumps({"pid":p.pid,"start":proc_start(p.pid),"file":str(Path(__file__).resolve()),"token":tok}))
    print("New job-scoped supervisor started; no signing or update submission.")

def child(d,mode,tok):
    # Refuse unrelated direct calls; wait for the self-issued, private identity file.
    for _ in range(25):
        if (d/"identity").is_file():break
        time.sleep(0.2)
    ck(child_matches(d,os.getpid(),tok),"supervisor not registered")
    code=1
    try:
        outer.run(mode);code=0
    except (ValueError,OSError,subprocess.SubprocessError,KeyboardInterrupt) as e:
        msg=str(e) if isinstance(e,ValueError) else type(e).__name__
        # Do not log installers, browser data, application secrets or unstructured external input.
        print("STOP: "+(msg if re.fullmatch(r"[A-Za-z0-9 _,.;:-]{1,120}",msg) else "verification failed"),flush=True)
    finally:
        atomic(d,"exit",str(code))
    return code

def parse(text,mode):
    rows=[];seen=[];digest=None
    for line in text.splitlines():
        if line.startswith("HC_REHEARSAL {"):
            x=outer.ev(line[len("HC_REHEARSAL "):]);digest=outer.accepted(x,mode,seen,digest);rows.append(x);seen.append(x)
    return rows

def wait(d,mode,goal):
    goals=["EXIT_OK",*outer.phases(mode)]
    ck(goal in goals,"bad gate for mode")
    # Per-gate upper bounds; the guest and overall Actions timeouts are independent limits.
    limit={"HOST_READY":45,"A_READY":95,"B_MERGED":36,"UI_DONE":100,"A_INSTALL_VERIFIED":70,"HISTORICAL_B_OBSERVED":70,"HISTORICAL_UI_DONE":95,"RELEASE_UI_DONE":95,"NEXT_TEST_UI_DONE":95,"EXIT_OK":10}[goal]*60
    end=time.monotonic()+limit
    while time.monotonic()<end:
        out=d/"out";ck(out.stat().st_size<=32768,"oversized supervisor output")
        raw=out.read_text()
        # Producer may still be writing a line. Only complete records are evidence.
        text=raw[:raw.rfind("\n")+1]
        rows=parse(text,mode)
        if (d/"exit").is_file() and (d/"exit").read_text()!="0":
            last=[x for x in text.splitlines() if re.fullmatch(r"STOP: [A-Za-z0-9 _,.;:-]{1,120}",x)]
            raise ValueError(last[-1] if last else "guest exited before required gate")
        for obj in rows:
            if obj["phase"]==goal:
                if goal in ("A_READY","B_MERGED"):
                    ck(rows[-1]["phase"]==goal and not (d/"exit").exists(),"publication gate is no longer current")
                    ident=json.loads((d/"identity").read_text())
                    ck(child_matches(d,ident["pid"],ident["token"]),"publication gate has no live supervisor")
                print("Verified guest evidence: "+json.dumps(obj,separators=(",",":")),flush=True);return
        if (d/"exit").is_file():
            success=(d/"exit").read_text()=="0"
            expected=outer.ok_marker(mode)
            if goal=="EXIT_OK" and success and expected in text.splitlines() and rows and rows[-1]["phase"]==outer.phases(mode)[-1]:
                print(expected);return
            # Only bounded sanitized producer reason, never raw QEMU or cloud-init log.
            last=[x for x in text.splitlines() if re.fullmatch(r"STOP: [A-Za-z0-9 _,.;:-]{1,120}",x)]
            raise ValueError(last[-1] if last else "guest exited before required gate")
        ident=json.loads((d/"identity").read_text())
        ck(child_matches(d,ident["pid"],ident["token"]),"supervisor gone")
        time.sleep(4)
    raise ValueError("gate deadline exceeded; no existing host fallback")

def cleanup(d):
    if not d.exists():return
    trusted(d)
    if not (d/"identity").exists() or (d/"exit").exists():return
    x=json.loads((d/"identity").read_text())
    # Hold a kernel reference before checking identity: a reused numeric PID must never receive SIGTERM.
    try:fd=os.pidfd_open(x["pid"],0)
    except ProcessLookupError:return
    try:
        if not child_matches(d,x["pid"],x["token"]):return
        try:signal.pidfd_send_signal(fd,signal.SIGTERM)
        except ProcessLookupError:return
        for _ in range(30):
            if (d/"exit").exists() or not alive(x["pid"],x["start"]):return
            time.sleep(1)
        raise ValueError("supervisor cleanup deferred to GitHub runner teardown")
    finally:os.close(fd)

def entry(argv):
    ck(len(argv) in (2,3),"invalid invocation")
    action,mode=argv[:2];outer.guard(os.environ,mode)
    if action=="launch" and mode==outer.merge.RELEASE_INTENT:
        outer.merge.approved_release_target()
    if action=="launch" and mode==outer.merge.NEXT_TEST_INTENT:
        outer.merge.approved_next_test_target()
    d=location(os.environ);os.umask(0o077)
    if action=="launch" and len(argv)==2:launch(d,mode);return 0
    if action=="cleanup" and len(argv)==2:cleanup(d);return 0
    trusted(d)
    if action=="child" and len(argv)==3:return child(d,mode,argv[2])
    if action=="wait" and len(argv)==3:wait(d,mode,argv[2]);return 0
    raise ValueError("unknown job action")

if __name__=="__main__":
    try:sys.exit(entry(sys.argv[1:]))
    except (ValueError,OSError,IndexError,KeyError) as e:
        print("STOP: "+(str(e) if isinstance(e,ValueError) else type(e).__name__),file=sys.stderr);sys.exit(1)
