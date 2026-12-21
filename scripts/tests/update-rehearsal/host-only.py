#!/usr/bin/env python3
"""A read-only PR may boot exactly one new Linux VM. No installation or release publishing."""
import  hashlib, json, os, re, secrets, shutil, signal, subprocess, sys, tempfile, time, uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
SERIAL = "20261215"
DIGEST = "8b30889c4dd7210ebb9a875fb57ea0a678064afcbeea2c73fc921352dacf8757"
IMAGE = "noble-server-cloudimg-amd64.img"
ROLES = {"db":"D", "storage":"H", "upload":"S"}
GUEST_PHASES = {"GUARD","DISKS","DOCKER","GITHUB","GHCR"}
BOOTSTRAP_PIN = {"bootstrap.py":"1f9bc85a796d74d0d5eadc7a82e7d7be3caf024883335612ccfeae1fb72aa66f",
                 "release-catalog.py":"02b5ce09df6123277ca6c1e5f37505254e2a82e1b23681f2c3adc9f7c7537284"}


def need(condition, reason):
    if not condition: raise ValueError(reason)


def run(*a, limit=180):
    return subprocess.run(a,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,check=True,timeout=limit).stdout


def guard(e):
    basic={"GITHUB_ACTIONS":"true","CI_RUNNER_KIND":"github-hosted","RUNNER_OS":"Linux","RUNNER_ARCH":"X64","GITHUB_REPOSITORY":"sv3t0v1k/homecloud"}
    need(all(e.get(k)==v for k,v in basic.items()),"requires hosted repository runner")
    if e.get("GITHUB_EVENT_NAME")=="workflow_dispatch":
        need(e.get("GITHUB_REF")=="refs/heads/main" and e.get("GITHUB_REF_PROTECTED")=="true","requires protected main")
        return
    need(e.get("GITHUB_EVENT_NAME")=="pull_request" and e.get("GITHUB_ACTOR")=="sv3t0v1k"
         and e.get("GITHUB_BASE_REF")=="main" and e.get("GITHUB_HEAD_REF")=="test/hc-ui-rehearsal-host"
         and e.get("CI_HEAD_REPO")==basic["GITHUB_REPOSITORY"] and e.get("CI_EVENT_ACTION")=="labeled"
         and e.get("CI_EVENT_LABEL")=="hc-run-host-fixture" and re.fullmatch(r"refs/pull/[1-9][0-9]*/merge",e.get("GITHUB_REF","")),
         "unapproved PR; no guest")


def qemu(d, nonce):
    need(re.fullmatch(r"[a-f0-9]{12}",nonce) and re.fullmatch(r"/[a-zA-Z0-9._/-]+",str(d)),"invalid fixture")
    cmd=["qemu-system-x86_64","-machine","q35,accel=kvm","-name","hc-ui-update-"+nonce,
         "-drive","if=pflash,unit=0,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd",
         "-drive",f"if=pflash,unit=1,format=raw,file={d}/uefi-vars.fd","-cpu","host","-smp","2","-m","4096","-no-reboot","-nodefaults","-display","none","-monitor","none","-serial","none",
         "-smbios","type=1,serial=hc-"+nonce,"-netdev","user,id=out,ipv6=off","-device","virtio-net-pci,netdev=out",
         "-device","virtio-scsi-pci,id=scsi","-drive",f"if=none,id=os,format=qcow2,file={d}/os.qcow2",
         "-device","scsi-hd,bus=scsi.0,drive=os,bootindex=1,serial=HCOS","-drive",f"if=none,id=seed,format=raw,file={d}/seed.img,readonly=on",
         "-device","scsi-cd,bus=scsi.0,drive=seed","-chardev",f"file,id=proof,path={d}/events",
         "-device","virtio-serial-pci","-device","virtserialport,chardev=proof,name=hc.status"]
    for role, suffix in ROLES.items():
        cmd.extend(["-drive",f"if=none,id={role},format=raw,file={d}/{role}.raw",
                    "-device",f"scsi-hd,bus=scsi.0,drive={role},rotation_rate={7200 if role=='storage' else 1},serial=HC{nonce}{suffix}"])
    return cmd


def safe_event(raw):
    obj=json.loads(raw)
    need(type(obj) is dict,"not an object")
    if obj.get("phase")=="STOP":
        need(set(obj)=={"phase","stage"} and obj.get("stage") in GUEST_PHASES,"malformed stop")
        raise ValueError("guest stopped at "+obj["stage"])
    fields={"phase","docker","compose","testCommit","tcp","disks"}
    need(set(obj)==fields and obj["phase"]=="KVM_HOST_ONLY_READY" and obj["tcp"]=="GHCR_HTTPS" and type(obj["disks"]) is int and obj["disks"]==3,"incomplete host-only proof")
    need(isinstance(obj["testCommit"],str) and re.fullmatch("[a-f0-9]{40}",obj["testCommit"]) and all(isinstance(obj[k],str) and re.fullmatch("[0-9][0-9a-zA-Z.+~-]{0,47}",obj[k]) for k in ("docker","compose")),"bad evidence")
    return obj


def fetch(url, dst, limit):
    run("curl","--fail","--silent","--show-error","--proto","=https","--max-filesize",str(limit),"--max-time","300","--retry","2","-o",str(dst),url,limit=720)


def image(d):
    url=f"https://cloud-images.ubuntu.com/noble/{SERIAL}/"
    for item,size in (("SHA256SUMS",2**21),("SHA256SUMS.gpg",2**16)):fetch(url+item,d/item,size)
    run("gpgv","--keyring","/usr/share/keyrings/ubuntu-cloudimage-keyring.gpg",str(d/"SHA256SUMS.gpg"),str(d/"SHA256SUMS"))
    matches=[m.group(1) for line in (d/"SHA256SUMS").read_text().splitlines() if (m:=re.fullmatch(r"([a-f0-9]{64}) [ *]"+re.escape(IMAGE),line))]
    need(matches==[DIGEST],"Canonical signed inventory does not match pinned image")
    base=d/"base.img";fetch(url+IMAGE,base,2*1024**3)
    with base.open("rb") as f:need(hashlib.file_digest(f,"sha256").hexdigest()==DIGEST,"image not verified")
    info=json.loads(run("qemu-img","info","--output=json",str(base)))
    need(info.get("format")=="qcow2" and "backing-filename" not in info and "data-file" not in info.get("format-specific",{}).get("data",{}),"unexpected base format")
    shutil.copyfile("/usr/share/OVMF/OVMF_VARS_4M.fd",d/"uefi-vars.fd");base.chmod(0o400);run("qemu-img","create","-q","-f","qcow2","-F","qcow2","-b",str(base),str(d/"os.qcow2"),"24G")


def seed(d,nonce):
    name="hc-ui-update-"+nonce
    disks={k:str(uuid.uuid4()) for k in ROLES}
    for k in disks:
        path=d/(k+".raw")
        with path.open("xb") as f:f.truncate((28 if k=="storage" else 16)*1024**3)
        run("mkfs.ext4","-q","-F","-m","0","-U",disks[k],str(path))
    data=[{"path":"/etc/hc-host-shape.json","permissions":"0600","content":json.dumps({"id":nonce,"disks":disks})},
          {"path":"/opt/hc-fixture/guest.py","permissions":"0644","content":(HERE/"host-only-guest.py").read_text()}]
    for name2, pin in BOOTSTRAP_PIN.items():
        src=HERE.parents[2]/"deploy/user"/name2;raw=src.read_bytes()
        need(hashlib.sha256(raw).hexdigest()==pin,"v1.0.6 bootstrap differs")
        data.append({"path":"/opt/hc-fixture/"+name2,"permissions":"0644","content":raw.decode()})
    config={"hostname":name,"preserve_hostname":False,"disable_root":True,"ssh_pwauth":False,"users":[],
            "package_update":True,"packages":["docker.io","docker-compose-v2","busybox-static","ca-certificates"],
            "write_files":data,"runcmd":[["/usr/bin/python3","-I","-B","/opt/hc-fixture/guest.py"]],
            "power_state":{"mode":"poweroff","delay":"now","timeout":30,"condition":True}}
    (d/"user-data").write_text("#cloud-config\n"+json.dumps(config))
    (d/"meta-data").write_text(f"instance-id: {name}\nlocal-hostname: {name}\n")
    run("cloud-localds",str(d/"seed.img"),str(d/"user-data"),str(d/"meta-data"))


def execute():
    guard(os.environ)
    need(os.geteuid()!=0 and sys.platform=="linux" and os.access("/dev/kvm",os.R_OK|os.W_OK),"requires unprivileged nested KVM; no fallback to existing servers")
    parent=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    need(shutil.disk_usage(parent).free>=5*1024**3,"host requires 5 GiB free")
    def interrupt(*_):raise KeyboardInterrupt
    signal.signal(signal.SIGTERM,interrupt); os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="hc-ui-host-only-",dir=parent) as tmp:
        d=Path(tmp);nonce=secrets.token_hex(6);image(d);seed(d,nonce)
        p=subprocess.Popen(qemu(d,nonce),stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:
            until=time.monotonic()+25*60; proof=None
            while True:
                out=d/"events";rc=p.poll()
                if out.is_file():
                    need(out.stat().st_size<=2048,"oversized guest reply")
                    blob=out.read_bytes()
                    if b"\n" in blob:
                        lines=blob.splitlines();need(len(lines)==1,"duplicate guest evidence");proof=safe_event(lines[0])
                if rc is not None:
                    need(rc==0 and proof is not None,"guest stopped without proof");print(json.dumps(proof),flush=True);break
                need(time.monotonic()<until,"guest timed out; no evidence");time.sleep(2)
        finally:
            if p.poll() is None:
                p.terminate()
                try:p.wait(timeout=10)
                except subprocess.TimeoutExpired:p.kill();p.wait(timeout=10)
    print("HOST_ONLY_NOT_AN_UPDATE")


if __name__=="__main__":
    try: execute()
    except (ValueError,OSError,subprocess.SubprocessError,KeyboardInterrupt) as e:
        print("STOP: "+(str(e) if isinstance(e,ValueError) else type(e).__name__),file=sys.stderr);sys.exit(1)
