#!/usr/bin/env python3
"""Unprivileged-host CI probe: runs as root *only* inside the newly created guest."""
import hashlib, io, json, os, re, runpy, secrets, socket, stat, subprocess, sys, tarfile, tempfile, uuid
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

EVENTS = "/dev/virtio-ports/hc.status"
ROLES = {"db":"D", "storage":"H", "upload":"S"}
STAGE = "GUARD"

def need(ok):
    if not ok: raise ValueError("fixture refused")

def out(*argv, data=None, limit=90):
    return subprocess.run(argv, input=data, stdin=None if data is not None else subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=limit).stdout

def disk_check(shape, role, row):
    need(row["type"]=="disk" and row["fstype"]=="ext4" and row["uuid"]==shape["disks"][role]
         and row["serial"]=="HC"+shape["id"]+ROLES[role] and row["rota"] in (True,False,1,0,"0","1")
         and (str(row["rota"]).lower() in ("true","1"))==(role=="storage") and not any(row["mountpoints"]))

def valid(shape, host, serial, virt):
    need(set(shape)=={"id","disks"} and re.fullmatch(r"[a-f0-9]{12}",shape["id"])
         and host=="hc-ui-update-"+shape["id"] and serial=="hc-"+shape["id"] and virt in ("kvm","qemu"))
    ids=shape["disks"];need(set(ids)==set(ROLES) and len(set(ids.values()))==3)
    for x in ids.values(): need(str(uuid.UUID(x,version=4))==x)

def emit(data):
    with open(EVENTS,"w",encoding="ascii") as f: print(json.dumps(data,separators=(",",":")),file=f,flush=True)

def main():
    global STAGE
    need(sys.platform=="linux" and os.geteuid()==0 and Path("/proc/1/comm").read_text().strip()=="systemd")
    need(not any(Path(p).exists() for p in ("/etc/homecloud","/var/lib/homecloud-update")))
    shape=json.loads(Path("/etc/hc-host-shape.json").read_text())
    valid(shape,socket.gethostname(),Path("/sys/class/dmi/id/product_serial").read_text().strip(),
          out("systemd-detect-virt","--vm").decode().strip())
    STAGE="DISKS"
    out("udevadm","settle","--timeout=30"); marker=secrets.token_hex(8)
    for role,uid in shape["disks"].items():
        dev=str((Path("/dev/disk/by-uuid")/uid).resolve(strict=True))
        need(stat.S_ISBLK(os.stat(dev).st_mode))
        row,=json.loads(out("lsblk","-dJ","-o","TYPE,SERIAL,FSTYPE,UUID,ROTA,MOUNTPOINTS",dev))["blockdevices"]
        disk_check(shape,role,row)
        mount=Path("/mnt/hc-"+role);mount.mkdir(mode=0o755)
        out("mount","-o","nodev,nosuid",dev,str(mount))
        need(out("findmnt","-n","-o","UUID","-M",str(mount)).decode().strip()==uid)
        (mount/"evidence").write_text(marker+"-"+role);(mount/"evidence").chmod(0o444)
    STAGE="DOCKER"
    out("systemctl","start","docker")
    def docker(*a, data=None):return out("docker","--host","unix:///var/run/docker.sock",*a,data=data)
    need(not docker("ps","-aq").strip() and b"rootless" not in docker("info","--format","{{json .SecurityOptions}}"))
    dv=docker("version","--format","{{.Server.Version}}").decode().strip()
    cv=docker("compose","version","--short").decode().strip().removeprefix("v")
    need(all(re.fullmatch(r"[0-9][0-9a-zA-Z.+~-]{0,47}",x) for x in (dv,cv)))
    project="hcrehearsal"+shape["id"];image=project+":local"
    busy=Path("/usr/bin/busybox");need(busy.is_file() and busy.stat().st_size<=8*1024**2)
    buffer=io.BytesIO()
    with tarfile.open(fileobj=buffer,mode="w") as tf:
        info=tarfile.TarInfo("busybox");info.mode=0o555;info.size=busy.stat().st_size
        with busy.open("rb") as f:tf.addfile(info,f)
    docker("image","import","-",image,data=buffer.getvalue())
    with tempfile.TemporaryDirectory(prefix="hc-nodata-") as tmp:
        f=Path(tmp)/"compose.json";f.write_text(json.dumps({"services":{"reader":{
            "image":image,"pull_policy":"never","entrypoint":["/busybox","cat"],
            "command":["/fixture-"+r+"/evidence" for r in ROLES],"user":"65534:65534","network_mode":"none",
            "read_only":True,"cap_drop":["ALL"],"security_opt":["no-new-privileges:true"],
            "volumes":[{"type":"bind","source":"/mnt/hc-"+r,"target":"/fixture-"+r,"read_only":True} for r in ROLES]}}}))
        rc=docker("compose","-p",project,"-f",str(f),"run","--rm","--no-deps","-T","reader")
        need(rc.decode()=="".join(marker+"-"+r for r in ROLES))
        docker("compose","-p",project,"-f",str(f),"down")
    docker("image","rm",image)
    STAGE="GITHUB"
    old=runpy.run_path("/opt/hc-fixture/bootstrap.py")
    x=old["catalogue_entry"](channel="test",test_public_der=old["trusted_test_public_key"]())
    need(re.fullmatch(r"test-[a-f0-9]{40}",x["tag"]) and re.fullmatch(r"(sha256:)?[a-f0-9]{64}",x["manifestSha256"]))
    STAGE="GHCR"
    try:
        with urlopen("https://ghcr.io/v2/",timeout=20) as res:need(res.status==200 and res.geturl()=="https://ghcr.io/v2/")
    except HTTPError as e:
        need(e.code==401 and e.geturl()=="https://ghcr.io/v2/" and 'realm="https://ghcr.io/' in e.headers.get("WWW-Authenticate",""))
    emit({"phase":"KVM_HOST_ONLY_READY","docker":dv,"compose":cv,"testCommit":x["tag"][5:],"tcp":"GHCR_HTTPS","disks":3})

if __name__=="__main__":
    try: main()
    except Exception:
        emit({"phase":"STOP","stage":STAGE});sys.exit(1)
