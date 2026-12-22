#!/usr/bin/env python3
"""Read-only, owner-dispatched hosted virtual-HDD browser gate; no release workflow."""
import hashlib
import json
import os
import re
import runpy
import secrets
import signal
import subprocess
import sys
import tempfile
import time
import uuid


from pathlib import Path

HERE = Path(__file__).resolve().parent
SOURCE = "050a9a025d100b1512bdc1c9a3a5e4e193e43716"
DIAG = runpy.run_path(str(HERE/"fixture-diagnostic.py"))
TREE = "cb1a938d672b97e085d231e5a5379618a70afbfa"
PINS = {
    "build-browser.py": "aca3c8aba99d5cdb814547643e5e604d603709b645e9024a5444c5f1df6d7645",
    "host-only.py": "57a1bc784df3b789d53ae6ad6eb89ec364663b534574e9a9f8c256129330cdd3",
}
ROLES = {"storage": "hdd", "upload": "ssd", "db": "postgres"}
STAGES = {"guard", "disks", "inputs", "chromium-sandbox", "user", "fixture", "proof"}
RECEIPT = {"phase", "source", "files", "folders", "bytes", "devices", "retryAfterMs", "nativeCompleteResponses", "reloaded"}


def need(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def run(*args, timeout=180, env=None, cwd=None, umask=-1):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=True, timeout=timeout, env=env, cwd=cwd, umask=umask).stdout


def guard(env):
    exact = {"GITHUB_ACTIONS":"true", "RUNNER_ENVIRONMENT":"github-hosted", "RUNNER_OS":"Linux",
             "RUNNER_ARCH":"X64", "GITHUB_REPOSITORY":"sv3t0v1k/homecloud", "GITHUB_ACTOR":"sv3t0v1k",
             "GITHUB_TRIGGERING_ACTOR":"sv3t0v1k", "GITHUB_EVENT_NAME":"workflow_dispatch",
             "GITHUB_REF":"refs/heads/main", "GITHUB_REF_PROTECTED":"true"}
    need(all(env.get(key) == value for key, value in exact.items()), "only protected owner manual hosted run")
    need(os.geteuid() != 0 and Path("/dev/kvm").is_char_device() and os.access("/dev/kvm",os.R_OK|os.W_OK),
         "nested KVM must be usable; do not fall back to another environment")


def pack_source(checkout, directory, output):
    # Reconstruct a fresh shallow repository, not a tar of runner checkout credentials.
    directory.mkdir()
    with tempfile.TemporaryDirectory() as isolated:
        clean = {"HOME": isolated, "PATH": "/usr/bin:/bin", "LANG": "C", "GIT_CONFIG_NOSYSTEM": "1"}
        git = lambda *args: run("git",*args,env=clean,cwd=directory)
        git("init","-q")
        git("-c","protocol.file.allow=always","fetch","--depth=1",checkout.as_uri(),SOURCE)
        # Docker COPY as root preserves these tracked source modes. Only
        # checkout's child umask differs; the enclosing source dir remains 0700.
        run("git","checkout","-q","--detach","FETCH_HEAD",env=clean,cwd=directory,umask=0o022)
        need((directory.stat().st_mode & 0o077)==0, "source archive boundary must stay private")
        need((directory/"backend/test/frontend-ssd-browser").stat().st_mode & 0o777==0o755
             and (directory/"backend/test/frontend-ssd-browser/server.cjs").stat().st_mode & 0o777==0o644,
             "tracked fixture source modes must survive Docker ownership change")
        need(git("rev-parse","HEAD","HEAD^{tree}").decode().splitlines() == [SOURCE,TREE], "source commit/tree mismatch")
        need(not git("status","--porcelain") and not git("remote"), "unexpected source mutation or remotes")
        need(digest(directory/"backend/test/frontend-ssd-browser/run-folder-browser-on-guest.sh") ==
             "67a050d24ff21fb9eb167c10ccbcaf9dc4d9d69dc9c353714fb6f9412a922c03", "fixture diagnostic no longer matches exact runner")
        # Heads alone pin content; no remote, runner config, auth, hooks or external credential files are copied.
        run("tar","-czf",str(output),"--exclude=.git/hooks","--exclude=.git/FETCH_HEAD","-C",str(directory),".")


def checked_receipt(line):
    evidence=json.loads(line)
    need(isinstance(evidence,dict), "invalid proof")
    if evidence.get("phase")=="STOP":
        if set(evidence)=={"phase","stage","step","browser","exit","oom","api","relay","bootstrap","apiExit","proof","upstream","timing"}:
            need(evidence["stage"]=="fixture" and evidence["step"] in DIAG["SHELL_STEPS"]
                 and evidence["browser"] in DIAG["STAGES"]|{"unavailable"}
                 and type(evidence["exit"]) is int and 1<=evidence["exit"]<=255
                 and (evidence["oom"] is None or type(evidence["oom"]) is bool)
                 and evidence["api"] in DIAG["API_STEPS"] and evidence["relay"] in DIAG["RELAY_STEPS"]
                 and DIAG["valid_bootstrap"](evidence["bootstrap"]) and DIAG["valid_proof"](evidence["proof"]) and DIAG["valid_upstream"](evidence["upstream"]) and DIAG["valid_timing"](evidence["timing"])
                 and (evidence["apiExit"] is None or (type(evidence["apiExit"]) is int and 0<=evidence["apiExit"]<=255)), "invalid fixture diagnostic")
            raise ValueError(f'guest step={evidence["step"]}; browser={evidence["browser"]}; exit={evidence["exit"]}; oom={evidence["oom"]}; api={evidence["api"]}; relay={evidence["relay"]}; bootstrap={evidence["bootstrap"]}; apiExit={evidence["apiExit"]}; proof={evidence["proof"]}; upstream={evidence["upstream"]}; timing={evidence["timing"]}')
        need(set(evidence)=={"phase","stage"} and evidence["stage"] in STAGES, "invalid stop")
        raise ValueError("guest stopped at "+evidence["stage"])
    need(set(evidence)==RECEIPT and evidence["phase"]=="PASS" and evidence["source"]==SOURCE
         and (evidence["files"],evidence["folders"],evidence["devices"])==(146,37,3) and evidence["reloaded"] is True,
         "unexpected folder proof")
    bounds={"bytes":(52*1024**2+1,60*1024**2),"retryAfterMs":(1000,300000),"nativeCompleteResponses":(2,20)}
    need(all(type(evidence[k]) is int and lo<=evidence[k]<=hi for k,(lo,hi) in bounds.items()), "proof values out of bounds")
    return evidence


def seed(work, nonce, mark):
    image_ids = {k:str(uuid.uuid4()) for k in ROLES}
    for dev in ROLES:
        with (work/(dev+".raw")).open("xb") as file:
            file.truncate(2*1024**3)
        run("mkfs.ext4","-q","-F","-m","0","-U",image_ids[dev],str(work/(dev+".raw")))
    diagnostic_inputs=[{"path":"/opt/hc-folder/"+file,"permissions":"0644","content":(HERE/file).read_text()}
                       for file in ("fixture-staged-runner.py","fixture-diagnostic.py")]
    env = {"HC_SHA":SOURCE,"HC_ID":nonce,"HC_MARK":mark,"HDD_UUID":image_ids["storage"],
           "SSD_UUID":image_ids["upload"],"PG_UUID":image_ids["db"]}
    config = {"hostname":"hc-folder-"+nonce,"disable_root":True,"ssh_pwauth":False,"users":[],
              "package_update":True,"packages":["docker.io","ca-certificates","curl","git","openssl","apparmor",
                  "libasound2t64","libatk-bridge2.0-0t64","libgbm1","libgtk-3-0t64","libnss3","libxdamage1","libxrandr2","libxkbcommon0"],
              "write_files":[{"path":"/etc/hc-folder-test.env","permissions":"0600",
                  "content":"\n".join(f"{key}={value}" for key,value in env.items())+"\n"},
                  {"path":"/opt/hc-folder/guest.sh","permissions":"0700","content":(HERE/"folder-guest.sh").read_text()}]+diagnostic_inputs,
              "runcmd":[["/bin/bash","/opt/hc-folder/guest.sh"]],
              "power_state":{"mode":"poweroff","delay":"now","timeout":30,"condition":True}}
    (work/"user-data").write_text("#cloud-config\n"+json.dumps(config))
    (work/"meta-data").write_text("instance-id: hc-folder-"+nonce+"\n")
    run("cloud-localds",str(work/"seed.img"),str(work/"user-data"),str(work/"meta-data"))


def execute():
    guard(os.environ)
    need(len(sys.argv)==3,"usage: hosted-folder.py exact-source-checkout clean-receipt.json")
    checkout, receipt = Path(sys.argv[1]).resolve(strict=True), Path(sys.argv[2]).absolute()
    parent=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    need(receipt.parent==parent and not os.path.lexists(receipt), "proof destination must be new inside RUNNER_TEMP")
    for filename, pin in PINS.items():
        need(digest(HERE/filename)==pin, "locked hosted helper identity mismatch")
    os.umask(0o077)
    helpers=runpy.run_path(str(HERE/"host-only.py"))
    with tempfile.TemporaryDirectory(prefix="hc-folder-",dir=parent) as tmp:
        work=Path(tmp); nonce=secrets.token_hex(6); mark=secrets.token_hex(16)
        inputs=work/"inputs"; inputs.mkdir()
        pack_source(checkout,work/"source",inputs/"source.tar.gz")
        run(sys.executable,"-IB",str(HERE/"build-browser.py"),str(inputs/"browser.tar.gz"),timeout=1500)
        (inputs/"SHA256SUMS").write_text("".join(f"{digest(inputs/name)}  {name}\n" for name in ("source.tar.gz","browser.tar.gz")))
        run("genisoimage","-quiet","-r","-J","-V","HCFOLDERINPUT","-o",str(work/"input.iso"),str(inputs),timeout=300)
        helpers["image"](work)
        seed(work,nonce,mark)
        command=helpers["qemu"](work,nonce) + ["-drive",f"if=none,id=folderinput,format=raw,file={work}/input.iso,readonly=on",
                  "-device","scsi-cd,bus=scsi.0,drive=folderinput"]
        # QEMU slirp permits package pulls, but no host port forwards or guest login.
        process=subprocess.Popen(command,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:
            until=time.monotonic()+70*60
            while process.poll() is None:
                events=work/"events"
                if events.exists():
                    need(events.stat().st_size<=4096,"oversized guest evidence")
                    lines=events.read_bytes().splitlines(keepends=True)
                    if lines and lines[-1].endswith(b"\n"): checked_receipt(b"".join(lines))
                need(time.monotonic()<until,"guest timeout")
                time.sleep(2)
            events=work/"events"
            need(process.returncode==0 and events.is_file() and 0<events.stat().st_size<=4096, "guest did not produce bounded evidence")
            lines=events.read_bytes().splitlines()
            need(len(lines)==1, "guest must produce exactly one receipt")
            proof=checked_receipt(lines[0])
            with receipt.open("x") as stream: json.dump(proof,stream); stream.write("\n")
        finally:
            if process.poll() is None:
                process.terminate()
                try: process.wait(timeout=10)
                except subprocess.TimeoutExpired: process.kill(); process.wait(timeout=10)


if __name__=="__main__":
    def interrupt(*_): raise KeyboardInterrupt
    signal.signal(signal.SIGTERM,interrupt)
    try: execute()
    except (ValueError,OSError,subprocess.SubprocessError,KeyboardInterrupt) as error:
        print("STOP folder guest: "+(str(error) if isinstance(error,ValueError) else type(error).__name__),file=sys.stderr)
        sys.exit(1)
