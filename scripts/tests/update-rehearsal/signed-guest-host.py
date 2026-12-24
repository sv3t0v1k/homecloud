#!/usr/bin/env python3
"""Run one guarded disposable guest for the fixed TEST or official RELEASE lanes."""
import hashlib, importlib.util, json, os, re, secrets, shutil, signal, stat, subprocess, sys, tempfile, time, uuid
from pathlib import Path
HERE=Path(__file__).resolve().parent
REPO=HERE.parents[2]
spec=importlib.util.spec_from_file_location("host_only_common",HERE/"host-only.py")
host=importlib.util.module_from_spec(spec);spec.loader.exec_module(host)
shared=importlib.util.spec_from_file_location("merge_evidence",HERE/"merge-evidence.py")
merge=importlib.util.module_from_spec(shared);shared.loader.exec_module(merge)
GUEST_PIN='c5e4a2a862074060317741d82fa556bb6a8cc5f42474cf864d8f8a98237b6483'
COMPOSE_SHA256="723f62efe9dfb25a6833a3ec11ebb559caf666d05d901d86cb7e3c0c074895c0"
diag_spec=importlib.util.spec_from_file_location("install_a_diagnostics",HERE/"install-a-diagnostics.py")
diagnostics=importlib.util.module_from_spec(diag_spec);diag_spec.loader.exec_module(diagnostics)
DIAGNOSTICS_PIN='ad79166e0cfd4b13800a514443ba738890a7c6d92ec32d69de7ad610f285ad99'
MERGE_PIN='a78c5bbc761051d425965af3f7eb3cb251be47e988afc50f5dd1251250e4f16c'
TOOL_PINS={
 "bootstrap.py":("deploy/user/bootstrap.py",host.BOOTSTRAP_PIN["bootstrap.py"]),
 "release-catalog.py":("deploy/user/release-catalog.py",host.BOOTSTRAP_PIN["release-catalog.py"]),
 "browser.cjs":("scripts/tests/signed-update-browser.cjs","167c5b2655d992dc9514d2e8a7ba3c1b957f0a95c67d6ca98f05ecdfba2b3c9f"),
 "signed-update-file-canary.cjs":("scripts/tests/signed-update-file-canary.cjs","8bbedcbde16440132370ccae62851c20b402b6828a7071ff7c349f1953ff56b9"),
 "host-probe.py":("scripts/tests/signed-update-host-probe.py","76b48a7bbc795957ba1dd23f270a6c3c227c036fa5cc9e27a5e8414967aa1e3e"),
 "observe-source.cjs":("scripts/tests/update-rehearsal/observe-source.cjs","fb28a440e1f4fd079b562779b9c67a8eeb99e09adee227a9e4d13737363c9c8a"),
}
GUEST_APT="""ca-certificates openssl python3-pexpect git sudo docker.io docker-compose-v2 apparmor libnss3-tools
libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2
libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6
libxfixes3 libxkbcommon0 libxrandr2 fonts-liberation libgtk-3-0t64 libvulkan1 libcurl4t64 xdg-utils""".split()
STOPS={"BOOT","GUARD","SYSTEMD_DOCKER","COMPOSE_PIN","BROWSER_SETUP","FIXTURE_ORIGIN","REFERENCE_CHECKOUT","PUBLISHED_A","INSTALL_A","SOURCE_UI","WAIT_MERGED_B","SIGNED_DISCOVERY_OR_UI","SIGNED_PROBE","SIGNED_RECEIPT",
       "OFFER_TIMEOUT_MISSING","OFFER_TIMEOUT_STALE","OFFER_TIMEOUT_CURRENT","OFFER_TIMEOUT_UNAVAILABLE",
       "OFFER_TIMEOUT_OTHER","SIGNED_CATALOGUE","HISTORICAL_INSTALL_GUARD","RELEASE_INSTALL_GUARD","NEXT_TEST_INSTALL_GUARD","SIGNED_BROWSER","SIGNED_REPORT"}
MODES={"guest-preflight":"host-only","guest-install-a":"install-a-only","signed-A-to-B":"signed-ui",merge.OBSERVE_INTENT:merge.OBSERVE_MODE,
       merge.HISTORICAL_INSTALL_INTENT:merge.HISTORICAL_INSTALL_MODE,merge.RELEASE_INTENT:merge.RELEASE_MODE,merge.NEXT_TEST_INTENT:merge.NEXT_TEST_MODE}

BROWSER_PHASES={"ARCHIVE_EXTRACT","USER_CREATE","NODE_PROBE","BINARY_PATH","APPARMOR_LOAD",
               "NSS_DB_CREATE","LOOPBACK_CERT","LOOPBACK_HTTPS","NSS_TRUST","CHROMIUM_PROBE",
               "CHROMIUM_LAUNCH","CHROMIUM_CONTEXT","HTTPS_RELAY","HTTPS_BODY","CHROMIUM_CLEANUP",
               "NATIVE_HTTPS","NATIVE_RESPONSE","ROUTE_FETCH","ROUTE_FULFILL","RELAY_GOTO_BEFORE_ROUTE",
               "RELAY_GOTO_DURING_ROUTE","RELAY_GOTO_AFTER_FULFILL","RELAY_RESPONSE","PROBE_ORIGIN",
               "LOOPBACK_CLEANUP","NSS_CLEANUP"}
BROWSER_KINDS={"COMMAND_FAILED","TIMEOUT","MISSING_FILE","PERMISSION_DENIED","IO_ERROR","ASSERTION_FAILED","UNEXPECTED"}
BROWSER_SPECIFIC={"SANDBOX_REFUSED":{"CHROMIUM_LAUNCH"},"MISSING_RUNTIME":{"CHROMIUM_LAUNCH"},
                  "TLS_REJECTED":{"HTTPS_RELAY","NATIVE_HTTPS","ROUTE_FETCH"},
                  "RESPONSE_MISMATCH":{"HTTPS_BODY","NATIVE_RESPONSE","ROUTE_FETCH","RELAY_RESPONSE"}}

def need(x,message):
    if not x: raise ValueError(message)

def guard(env,intent):
    need(intent in MODES,"explicit approved mode required")
    # Only an owner dispatch on the protected main workflow may ever install even a fixture.
    need(env.get("GITHUB_EVENT_NAME")=="workflow_dispatch" and env.get("GITHUB_ACTOR")=="sv3t0v1k"
         and env.get("GITHUB_TRIGGERING_ACTOR","sv3t0v1k")=="sv3t0v1k","owner dispatch only")
    host.guard(env)
    if intent in (merge.RELEASE_INTENT,merge.NEXT_TEST_INTENT):
        need(env.get("GITHUB_TRIGGERING_ACTOR")=="sv3t0v1k","explicit signed UI owner dispatch only")
    need(env.get("HC_GUEST_INTENT")==intent,"requested and observed workflow inputs differ")

def private_regular(p,limit,pin=None):
    s=p.lstat()
    need(stat.S_ISREG(s.st_mode) and not p.is_symlink() and 0<s.st_size<=limit,"unsafe tool asset")
    if pin:
        with p.open("rb") as f:need(hashlib.file_digest(f,"sha256").hexdigest()==pin,"tool identity differs; review required")

def plan(n,mode,source=None):
    need(re.fullmatch(r"[a-f0-9]{12}",n) and mode in MODES,"invalid plan")
    if mode==merge.RELEASE_INTENT:
        need(source==merge.RELEASE_BASELINE_COMMIT,"expected exact historical RELEASE 1.0.8")
        target=merge.approved_release_target()["commit"]
    elif mode==merge.NEXT_TEST_INTENT:
        need(source==merge.PUBLISHED_A,"expected exact immutable TEST A")
        target=merge.approved_next_test_target()["commit"]
    else:
        need(source is None if mode=="guest-preflight" else source==merge.PUBLISHED_A,"expected exact published A merge")
        target=merge.PUBLISHED_B if mode==merge.HISTORICAL_INSTALL_INTENT else merge.B_HEAD
    return {"id":n,"host":"hc-ui-update-"+n,"mode":MODES[mode],"ssd":True,"source":source,"target":target,
            "disks":{r:str(uuid.uuid4()) for r in host.ROLES}}

def stage_install_compose(p,browser,media):
    if p["mode"]=="host-only":
        return
    need(p["mode"] in ("install-a-only","signed-ui",*merge.HISTORICAL_MODES,merge.RELEASE_MODE,merge.NEXT_TEST_MODE),"invalid Compose fixture mode")
    source=browser.parent/"hc-ui-qualified-compose"
    private_regular(source,96*1024**2,COMPOSE_SHA256)
    shutil.copyfile(source,media/"docker-compose.bin")


def build(d,p,browser):
    # No guest or host path, key or endpoint is configurable by the dispatching user.
    guest=HERE/"guest.py";private_regular(guest,128*1024,GUEST_PIN)
    helper=HERE/"merge-evidence.py";private_regular(helper,64*1024,MERGE_PIN)
    diagnostic=HERE/"install-a-diagnostics.py";private_regular(diagnostic,64*1024,DIAGNOSTICS_PIN)
    private_regular(browser,1024**3)
    media=d/"tools";media.mkdir(mode=0o700)
    for name,(relative,checksum) in TOOL_PINS.items():
        src=REPO/relative;private_regular(src,4*1024**2,checksum)
        shutil.copyfile(src,media/name)
    # Copy, do not hardlink from a caller-selected location to the read-only medium.
    shutil.copyfile(browser,media/"browser.tar.gz")
    stage_install_compose(p,browser,media)
    host.run("genisoimage","-quiet","-iso-level","3","-r","-J","-V","HCUITOOLS","-o",str(d/"tools.iso"),str(media))
    disks=p["disks"]
    for r,uid in disks.items():
        path=d/(r+".raw")
        with path.open("xb") as f:f.truncate((28 if r=="storage" else 16)*1024**3)
        host.run("mkfs.ext4","-q","-F","-m","0","-U",uid,str(path))
    # No default guest account, root password, SSH port or SSH key. Mount only the fixture ISO.
    launcher='''#!/bin/sh
set -eu
fail() { printf '%s\\n' '{"phase":"STOP","stage":"BOOT"}' >/dev/virtio-ports/hc.status || :; exit 1; }
test -c /dev/virtio-ports/hc.status || exit 1
mkdir -p /mnt/hc-tools || fail
mount -t iso9660 -o ro,nosuid,nodev,noexec LABEL=HCUITOOLS /mnt/hc-tools || fail
exec /usr/bin/python3 -IB /opt/hc-fixture/guest.py
'''
    data=[{"path":"/etc/hc-fixture.json","permissions":"0600","content":json.dumps(p)},
          {"path":"/opt/hc-fixture/guest.py","permissions":"0644","content":guest.read_text()},
          {"path":"/opt/hc-fixture/merge-evidence.py","permissions":"0644","content":helper.read_text()},
          {"path":"/opt/hc-fixture/install-a-diagnostics.py","permissions":"0644","content":diagnostic.read_text()},
          {"path":"/opt/hc-fixture/start","permissions":"0700","content":launcher}]
    config={"hostname":p["host"],"preserve_hostname":False,"disable_root":True,"ssh_pwauth":False,"users":[],
            "package_update":True,"packages":GUEST_APT,"write_files":data,"runcmd":[["/opt/hc-fixture/start"]],
            "power_state":{"mode":"poweroff","delay":"now","timeout":30,"condition":True}}
    (d/"user-data").write_text("#cloud-config\n"+json.dumps(config))
    (d/"meta-data").write_text(f"instance-id: {p['host']}\nlocal-hostname: {p['host']}\n")
    host.run("cloud-localds",str(d/"seed.img"),str(d/"user-data"),str(d/"meta-data"))

def command(d,n,mode="guest-preflight"):
    need(mode in MODES,"invalid VM mode")
    argv=host.qemu(d,n)
    # Stock v1.0.6 preflight requires >= 7 GiB MemTotal inside the guest.
    argv[argv.index("-m")+1]="5120" if mode=="guest-preflight" else "8192"
    return argv+["-drive",f"if=none,id=tools,format=raw,file={d}/tools.iso,readonly=on",
                 "-device","scsi-cd,bus=scsi.0,drive=tools"]

def ev(raw):
    def nodups(kvs):
        result={}
        for k,v in kvs:
            need(k not in result,"duplicate event field");result[k]=v
        return result
    x=json.loads(raw,object_pairs_hook=nodups);need(isinstance(x,dict),"invalid event")
    return x

def phases(mode):
    need(mode in MODES,"invalid evidence mode")
    if mode=="guest-preflight":return ["HOST_READY"]
    if mode=="guest-install-a":return ["HOST_READY","A_INSTALL_VERIFIED"]
    if mode==merge.OBSERVE_INTENT:return ["HOST_READY","HISTORICAL_B_OBSERVED"]
    if mode==merge.HISTORICAL_INSTALL_INTENT:return ["HOST_READY","HISTORICAL_UI_DONE"]
    if mode==merge.RELEASE_INTENT:return ["HOST_READY","RELEASE_UI_DONE"]
    if mode==merge.NEXT_TEST_INTENT:return ["HOST_READY","NEXT_TEST_UI_DONE"]
    return ["HOST_READY","A_READY","B_MERGED","UI_DONE"]


def ok_marker(mode):
    return {"guest-preflight":"BROWSER_HOST_ONLY_NOT_AN_UPDATE",
            "guest-install-a":"SIGNED_TEST_A_INSTALLED_NOT_AN_UPDATE",
            "signed-A-to-B":"SIGNED_TEST_UI_VERIFIED",
            merge.OBSERVE_INTENT:"SIGNED_TEST_B_OBSERVED_NOT_AN_UPDATE",
            merge.HISTORICAL_INSTALL_INTENT:"SIGNED_TEST_HISTORICAL_UI_VERIFIED",
            merge.RELEASE_INTENT:"SIGNED_RELEASE_UI_VERIFIED",
            merge.NEXT_TEST_INTENT:"SIGNED_NEXT_TEST_UI_VERIFIED"}[mode]


FILE_CANARY_PASS="STOCK_FILE_CONTINUITY_VERIFIED"
FILE_FAILURES={"FILE_CANARY_SOURCE_FAILED":0,"FILE_CANARY_TARGET_FAILED":1}

def accepted(x,mode,seen,source_id):
    order=phases(mode)
    name=x.get("phase")
    if name=="STOP":
        browser_fields={"phase","stage","updatePhase","kind","submissions","queued"}
        if set(x) in (browser_fields,browser_fields|{"worker"}) and x.get("stage")=="SIGNED_BROWSER":
            phase,kind,count,ack=x["updatePhase"],x["kind"],x["submissions"],x["queued"]
            need(mode in ("signed-A-to-B",*merge.HISTORICAL_INTENTS,merge.RELEASE_INTENT,merge.NEXT_TEST_INTENT) and [row["phase"] for row in seen]==order[:-1]
                 and type(phase) is str and phase in merge.UPDATE_UI_PHASES and type(kind) is str and kind in merge.UPDATE_UI_CODES
                 and type(count) is int and count in ((0,) if mode==merge.OBSERVE_INTENT else (0,1))
                 and type(ack) is bool and (not ack or count==1)
                 and ((phase=="post_install_evidence")==(kind in merge.POST_INSTALL_EVIDENCE_CODES))
                 and (phase!="post_install_evidence" or (mode in (merge.HISTORICAL_INSTALL_INTENT,merge.RELEASE_INTENT,merge.NEXT_TEST_INTENT) and count==1 and ack)),
                 "malformed refusal")
            if "worker" in x:
                worker=x["worker"]
                need(mode!=merge.OBSERVE_INTENT and (phase,kind,count,ack)==("await_host_terminal","HOST_REFUSED_UPDATE",1,True)
                     and merge.worker_refusal(worker),"malformed refusal")
                raise ValueError(f"WORKER {worker['status']} {worker['phase']} {worker['reasonCode']}; admitted 1; queued 1")
            raise ValueError(f"SIGNED_BROWSER {phase}: {kind}; admitted {count}; queued {int(ack)}")
        if set(x)=={"phase","stage","fileCheck","submissions"} and x.get("stage")=="SIGNED_DISCOVERY_OR_UI":
            kind,count=x["fileCheck"],x["submissions"]
            need(mode=="signed-A-to-B" and [row["phase"] for row in seen]==order[:-1]
                 and type(kind) is str and kind in FILE_FAILURES and type(count) is int
                 and count==FILE_FAILURES[kind],"malformed refusal")
            raise ValueError(f"guest stopped at {kind}; update submissions {count}")
        if set(x)=={"phase","stage","browserPhase","kind"} and x.get("stage")=="BROWSER_SETUP":
            phase,kind=x["browserPhase"],x["kind"]
            need(type(phase) is str and type(kind) is str and phase in BROWSER_PHASES
                 and (kind in BROWSER_KINDS or phase in BROWSER_SPECIFIC.get(kind,())),"malformed refusal")
            raise ValueError(f"guest stopped at BROWSER_SETUP {phase}: {kind}")
        fields={"phase","stage","installPhase","kind"}
        if x.get("stage")=="INSTALL_A" and fields<=x.keys():
            stage,kind=x["installPhase"],x["kind"]
            need(mode!="guest-preflight" and diagnostics.accept(stage,kind),"malformed refusal")
            if diagnostics.needs_runtime(diagnostics.InstallFailure(stage,kind)):
                earlier=["HOST_READY"]
                mandatory=fields|{"compose"}
                need([row["phase"] for row in seen]==earlier and
                     mandatory<=x.keys()<=mandatory|{"runtime","startup"} and
                     ("runtime" not in x or type(x["runtime"]) is dict),"malformed refusal")
                try:
                    summary=diagnostics.runtime_summary(x["compose"],x.get("runtime"))
                    suffix=" "+diagnostics.startup_summary(x["startup"]) if "startup" in x else ""
                except ValueError:raise ValueError("malformed refusal") from None
                prefix="INSTALL_A" if suffix else "guest stopped at INSTALL_A"
                reason=f"{prefix} {stage}: {kind.removeprefix('INSTALLER_')}; {summary}{suffix}"
                need(len(reason)<=120,"malformed refusal")
                raise ValueError(reason)
            need(set(x)==fields,"malformed refusal")
            raise ValueError(f"guest stopped at INSTALL_A {stage}: {kind}")
        need(set(x)=={"phase","stage"} and x.get("stage") in STOPS,"malformed refusal")
        suffix="; admissions unknown" if x["stage"] in ("SIGNED_BROWSER","SIGNED_REPORT") else ""
        raise ValueError("guest stopped at "+x["stage"]+suffix)
    need(len(seen)<len(order) and name==order[len(seen)],"out-of-order guest evidence")
    if name=="HOST_READY":
        need(set(x)=={"phase"},"nonminimal readiness")
    elif name in ("A_INSTALL_VERIFIED","A_READY"):
        need(set(x)=={"phase","source","sourceId"} and x["source"]==merge.PUBLISHED_A
             and x["sourceId"]==merge.PUBLISHED_A_MANIFEST,"exact installed A evidence missing")
        source_id=x["sourceId"]
    elif name=="HISTORICAL_B_OBSERVED":
        need(set(x)=={"phase","source","target","sourceId","targetId","submissions"}
             and (x["source"],x["sourceId"],x["target"],x["targetId"])==
                 (merge.PUBLISHED_A,merge.PUBLISHED_A_MANIFEST,merge.PUBLISHED_B,merge.PUBLISHED_B_MANIFEST)
             and type(x["submissions"]) is int and x["submissions"]==0,"historical observation proof missing")
        source_id=x["sourceId"]

    elif name=="HISTORICAL_UI_DONE":
        need(set(x)=={"phase","source","target","sourceId","targetId","submissions","queued","result","files"}
             and (x["source"],x["sourceId"],x["target"],x["targetId"],x["result"],x["files"])==
                 (merge.PUBLISHED_A,merge.PUBLISHED_A_MANIFEST,merge.PUBLISHED_B,merge.PUBLISHED_B_MANIFEST,
                  "INSTALLED_UI",FILE_CANARY_PASS)
             and type(x["submissions"]) is int and x["submissions"]==1 and x["queued"] is True,
             "historical installation proof missing")
        source_id=x["sourceId"]
    elif name=="NEXT_TEST_UI_DONE":
        next_target=merge.approved_next_test_target()
        need(set(x)=={"phase","source","target","sourceId","targetId","submissions","queued","result","files"}
             and (x["source"],x["sourceId"],x["target"],x["targetId"],x["result"],x["files"])==
                 (merge.PUBLISHED_A,merge.PUBLISHED_A_MANIFEST,next_target["commit"],next_target["manifest"],
                  "INSTALLED_UI",FILE_CANARY_PASS)
             and type(x["submissions"]) is int and x["submissions"]==1 and x["queued"] is True,
             "next signed TEST installation proof missing")
        source_id=x["sourceId"]
    elif name=="RELEASE_UI_DONE":
        release=merge.approved_release_target()
        need(set(x)=={"phase","source","target","sourceId","targetId","targetTag","submissions","queued","result","files"}
             and (x["source"],x["sourceId"],x["target"],x["targetId"],x["targetTag"],x["result"],x["files"])==
                 (merge.RELEASE_BASELINE_COMMIT,merge.RELEASE_BASELINE_MANIFEST,release["commit"],release["manifest"],release["tag"],
                  "INSTALLED_UI",FILE_CANARY_PASS)
             and type(x["submissions"]) is int and x["submissions"]==1 and x["queued"] is True,
             "signed RELEASE installation proof missing")
        source_id=x["sourceId"]
    elif name=="B_MERGED":
        need(set(x)=={"phase","source","target","sourceId","tree"} and x["source"]==seen[1]["source"]
             and x["sourceId"]==source_id and merge.actual_sha(x["target"])
             and x["target"]!=x["source"] and x["tree"]==merge.B_TREE,"B merge binding missing")
    else:
        need(set(x)=={"phase","source","target","sourceId","targetId","submissions","result","files"} and
             (x["source"],x["target"],x["sourceId"],x["result"])==
             (seen[1]["source"],seen[2]["target"],source_id,"INSTALLED_UI") and
             type(x["targetId"]) is str and re.fullmatch(r"[a-f0-9]{64}",x["targetId"]) and x["targetId"]!=source_id
             and type(x["submissions"]) is int and x["submissions"]==1 and x["files"]==FILE_CANARY_PASS,
             "positive UI proof missing")
    return source_id

def official_release_target():
    for name in ("bootstrap.py","release-catalog.py"):
        relative,checksum=TOOL_PINS[name]
        private_regular(REPO/relative,4*1024**2,checksum)
    return merge.verify_official_release_target(REPO/"deploy/user/bootstrap.py")


def official_next_test_target():
    for name in ("bootstrap.py","release-catalog.py"):
        relative,checksum=TOOL_PINS[name]
        private_regular(REPO/relative,4*1024**2,checksum)
    return merge.verify_next_test_target(REPO/"deploy/user/bootstrap.py")


def live_binding(repo,source,x):
    if x["phase"]=="HOST_READY":
        return
    need(x.get("source")==source,"guest actual A differs from admitted GitHub merge")
    if x["phase"]=="HISTORICAL_B_OBSERVED":
        need(merge.admit_published_pair(repo)==(source,x["target"]),"historic pair differs at supervisor")
        return

    if x["phase"]=="HISTORICAL_UI_DONE":
        try:
            need(merge.admit_published_pair(repo)==(source,x["target"]),"historic pair differs at supervisor")
        except merge.Pending as error:
            raise ValueError(f"HISTORICAL_UI_DONE binding: {error}; admitted 1; queued 1") from None
        except (ValueError,OSError,subprocess.SubprocessError):
            raise ValueError("HISTORICAL_UI_DONE binding refused; admitted 1; queued 1") from None
        return
    if x["phase"]=="NEXT_TEST_UI_DONE":
        try:
            target=official_next_test_target()
            need((x["target"],x["targetId"])==(target["commit"],target["manifest"])
                 and merge.test_tip(repo)==target["commit"],
                 "official signed next TEST target drifted")
        except (ValueError,OSError,subprocess.SubprocessError):
            raise ValueError("NEXT_TEST_UI_DONE official binding refused; admitted 1; queued 1") from None
        return
    if x["phase"]=="RELEASE_UI_DONE":
        try:
            target=official_release_target()
            need((x["target"],x["targetId"],x["targetTag"])==(target["commit"],target["manifest"],target["tag"]),
                 "official signed RELEASE target drifted")
        except (ValueError,OSError,subprocess.SubprocessError):
            raise ValueError("RELEASE_UI_DONE official binding refused; admitted 1; queued 1") from None
        return
    if x["phase"]=="B_MERGED":
        # Guest and supervisor independently see the same GitHub PR and exact current TEST commit.
        for i in range(3):
            try:
                merge.admit(repo,"B",source=source,exact=x["target"])
                return
            except merge.Pending:
                if i==2:raise ValueError("canonical B merge evidence unavailable to supervisor") from None
                time.sleep(8)
    else:
        needed=x["target"] if x["phase"]=="UI_DONE" else source
        need(merge.test_tip(repo)==needed,"canonical TEST moved before guest evidence")

def follow(p,d,mode,repo=None,source=None):
    seen=[];at=0;ident=None;deadline=time.monotonic()+{"guest-preflight":35,"guest-install-a":75,"signed-A-to-B":230,merge.OBSERVE_INTENT:75,merge.HISTORICAL_INSTALL_INTENT:100,merge.RELEASE_INTENT:100,merge.NEXT_TEST_INTENT:100}[mode]*60
    terminal=phases(mode)[-1]
    while True:
        rc=p.poll();out=d/"events"
        if out.exists():
            need(out.stat().st_size<=4096,"unexpected guest response size")
            raw=out.read_bytes();complete=raw[:raw.rfind(b"\n")+1].splitlines()
            need(len(complete)>=at,"guest event history truncated")
            for line in complete[at:]:
                x=ev(line);ident=accepted(x,mode,seen,ident)
                if mode!="guest-preflight":live_binding(repo,source,x)
                seen.append(x);at+=1
                print("HC_REHEARSAL "+json.dumps(x,separators=(",",":")),flush=True)
        if rc is not None:
            need(rc==0 and seen and seen[-1]['phase']==terminal and out.exists() and out.read_bytes().endswith(b"\n"),
                 "guest exited without final evidence");return
        need(time.monotonic()<deadline,"guest timed out; no live fallback")
        time.sleep(2)

def host_available_memory(meminfo, cgroup, root):
    rows=re.findall(r"^MemAvailable:\s+([0-9]+)\s+kB$",meminfo,re.M)
    need(len(rows)==1,"host MemAvailable unavailable")
    available=int(rows[0])*1024
    unified=[line[3:] for line in cgroup.splitlines() if line.startswith("0::")]
    # The hosted Ubuntu runner uses cgroup v2; honor finite limits in this process's ancestors too.
    if unified:
        need(len(unified)==1 and unified[0].startswith("/") and ".." not in Path(unified[0]).parts,
             "invalid host memory cgroup")
        root=root.resolve(strict=True)
        leaf=(root/unified[0].lstrip("/")).resolve(strict=True)
        need(leaf==root or root in leaf.parents,"host memory cgroup outside root")
        for group in (leaf,*leaf.parents):
            maximum,current=group/"memory.max",group/"memory.current"
            if maximum.exists():
                limit=maximum.read_text().strip()
                if limit!="max":
                    used=current.read_text().strip()
                    need(limit.isascii() and used.isascii() and limit.isdecimal() and used.isdecimal(),
                         "invalid cgroup memory counters")
                    available=min(available,max(0,int(limit)-int(used)))
            if group==root:break
    return available


# Host-only subprocess receipts: never include a command, URL, output, or exception text.
_HOST_STAGES = frozenset({
    "REFERENCE_INIT", "NEXT_TEST_CATALOGUE", "NEXT_TEST_GIT", "RELEASE_CATALOGUE",
    "HISTORICAL_GIT", "SOURCE_GIT", "OPEN_PAIR", "HOST_IMAGE", "HOST_MEDIA", "QEMU_START",
})


def host_stage(stage, action, *args, **kwargs):
    if stage not in _HOST_STAGES:
        raise ValueError("invalid closed supervisor stage")
    try:
        return action(*args, **kwargs)
    except subprocess.CalledProcessError as error:
        status = error.returncode
        code = str(status) if type(status) is int and -255 <= status <= 255 else "UNKNOWN"
        raise ValueError(f"HOST_PREFLIGHT {stage} EXIT {code}") from None
    except subprocess.TimeoutExpired:
        raise ValueError(f"HOST_PREFLIGHT {stage} TIMEOUT") from None



def run(intent):
    guard(os.environ,intent)
    if intent in ("signed-A-to-B",*merge.HISTORICAL_INTENTS):merge.approved_pull("B")
    if intent==merge.RELEASE_INTENT:merge.approved_release_target()
    if intent==merge.NEXT_TEST_INTENT:merge.approved_next_test_target()
    need(sys.platform=="linux" and os.geteuid()!=0 and os.access("/dev/kvm",os.R_OK|os.W_OK),"unprivileged nested KVM required")
    tmp=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    need(shutil.disk_usage(tmp).free>=9*1024**3,"need 9 GiB physical free before VM")
    avail=host_available_memory(Path("/proc/meminfo").read_text(),
                               Path("/proc/self/cgroup").read_text(),Path("/sys/fs/cgroup"))
    minimum=6 if intent=="guest-preflight" else 10
    need(avail>=minimum*1024**3,f"need {minimum} GiB available for this guest; no existing host fallback")
    browser=tmp/"hc-ui-browser.tar.gz"
    os.umask(0o077)
    def cancel(*_):raise KeyboardInterrupt
    signal.signal(signal.SIGTERM,cancel)
    with tempfile.TemporaryDirectory(prefix="hc-ui-positive-",dir=tmp) as name:
        d=Path(name);n=secrets.token_hex(6);repo=None;source=None
        if intent==merge.RELEASE_INTENT:
            host_stage("RELEASE_CATALOGUE",official_release_target)
            source=merge.RELEASE_BASELINE_COMMIT
        elif intent!="guest-preflight":
            repo=d/"verified-github-commits"
            host_stage("REFERENCE_INIT",merge.new_repo,repo)
            if intent==merge.NEXT_TEST_INTENT:
                next_target=host_stage("NEXT_TEST_CATALOGUE",official_next_test_target)
                source,git_target=host_stage("NEXT_TEST_GIT",merge.admit_next_test_pair,repo)
                need(git_target==next_target["commit"],"next signed TEST and Git disagree")
            elif intent in merge.HISTORICAL_INTENTS:
                source,_=host_stage("HISTORICAL_GIT",merge.admit_published_pair,repo,prelaunch=True)
            else:
                source=host_stage("SOURCE_GIT",merge.admit,repo,"A",exact=merge.PUBLISHED_A,prelaunch=True)
            if intent=="signed-A-to-B":
                need(host_stage("OPEN_PAIR",merge.pull_before_guest,"B",merged=False) is None,"approved B already merged before A")
        print("HC_REHEARSAL preparing verified disposable media",flush=True)
        host_stage("HOST_IMAGE",host.image,d)
        host_stage("HOST_MEDIA",build,d,plan(n,intent,source),browser)
        p=host_stage("QEMU_START",subprocess.Popen,command(d,n,intent),stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:follow(p,d,intent,repo,source)
        finally:
            if p.poll() is None:
                p.terminate()
                try:p.wait(timeout=10)
                except subprocess.TimeoutExpired:p.kill();p.wait(timeout=10)
    print(ok_marker(intent),flush=True)

if __name__=="__main__":
    try:
        need(len(sys.argv)==2,"exactly one intent required");run(sys.argv[1])
    except (ValueError,OSError,subprocess.SubprocessError,KeyboardInterrupt) as error:
        # Do not publish console buffers, installer answers, Docker settings or auth material.
        print("STOP: "+(str(error) if isinstance(error,ValueError) else type(error).__name__),file=sys.stderr);sys.exit(1)
