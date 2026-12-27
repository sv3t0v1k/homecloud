"""Entrypoint of the explicitly installed NAS/local storage manager.

Configuration paths are derived only from a root-owned systemd instance
name. This service is never automatically installed by HomeCloud updates.
"""
from __future__ import annotations

import ipaddress
import json
import os
import pathlib
import re
import stat
import sys

# Python isolated mode (-I -S) does not include script dir by design.
# Only add the directory of this root-installed executable, never user paths.
if __name__=="__main__":
    program=pathlib.Path(__file__).absolute()
    for part in (program,*program.parents):
        st=part.lstat()
        if st.st_uid!=0 or st.st_mode&0o022 or stat.S_ISLNK(st.st_mode):
            raise SystemExit("unsafe authority program")
    sys.path.insert(0,str(program.parent))

from authority import Authority, Rejected, known_id
from server import ManagementServer, LocalBinding, SHA, server_context,json_unique
from nfs_binding import NfsBinding

def instance(value):
    if not isinstance(value,str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,20}",value):
        raise Rejected("invalid instance")
    return value

def config_schema(value):
    keys={"version","sourceIdentity","rootIdentity","trashIdentity","listen",
          "port","clientCertificateSha256","nfs"}
    if (not isinstance(value,dict) or set(value)!=keys or type(value["version"]) is not int or
        value["version"]!=1 or not known_id(value["rootIdentity"]) or
        not known_id(value["trashIdentity"]) or value["rootIdentity"]==value["trashIdentity"] or
        not isinstance(value["sourceIdentity"],str) or
        not isinstance(value["clientCertificateSha256"],str) or
        not SHA.fullmatch(value["clientCertificateSha256"]) or
        type(value["port"]) is not int or not 1024<=value["port"]<=65535 or
        not isinstance(value["listen"],str)):
        raise Rejected("invalid authority profile")
    try:
        addr=ipaddress.IPv4Address(value["listen"])
        if not (addr.is_loopback or any(addr in ipaddress.IPv4Network(n)
            for n in ("10.0.0.0/8","172.16.0.0/12","192.168.0.0/16"))):
            raise ValueError()
    except ValueError as exc:
        raise Rejected("invalid private endpoint") from exc
    nfs=value["nfs"]
    if nfs is None:
        if not SHA.fullmatch(value["sourceIdentity"]):
            raise Rejected("invalid local source")
    elif (not re.fullmatch(r"nfs-v1:[0-9a-f]{64}",value["sourceIdentity"]) or
          not isinstance(nfs,dict) or
          set(nfs)!={"export","filesystemRoot","rootHandleSha256","markerSha256"} or
          not all(isinstance(v,str) for v in nfs.values()) or
          not SHA.fullmatch(nfs["rootHandleSha256"]) or not SHA.fullmatch(nfs["markerSha256"]) or
          not re.fullmatch(r"[0-9.]+:/[A-Za-z0-9_./-]*",nfs["export"]) or
          not re.fullmatch(r"/[A-Za-z0-9_./-]*",nfs["filesystemRoot"])):
        raise Rejected("only separately approved v2 RO NFS may be managed")
    return value

def protected_file(path):
    # Entire chain is owned by root and never writable by the service.
    p=pathlib.Path(path)
    for parent in p.parents:
        stat_info=parent.lstat()
        if not stat.S_ISDIR(stat_info.st_mode) or stat_info.st_uid!=0 or stat_info.st_mode&0o022:
            raise Rejected("unsafe config parent")
    info=p.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid!=0 or info.st_nlink!=1 or
        info.st_mode&0o037 or info.st_size<=0 or info.st_size>65536):
        raise Rejected("unsafe config file")
    return p

def main():
    if len(sys.argv)!=2 or os.geteuid()==0:
        raise Rejected("dedicated non-root service account required")
    name=instance(sys.argv[1])
    cfg=pathlib.Path("/etc/homecloud-library-manager")/name
    profile=config_schema(json.loads(protected_file(cfg/"authority.json").read_text(),
                                     object_pairs_hook=json_unique))
    root=pathlib.Path("/srv/homecloud-managed")/name/"data"
    journal=pathlib.Path("/var/lib/homecloud-library-manager")/name/"journal"
    authority=Authority(root,journal,profile["rootIdentity"],profile["trashIdentity"])
    try:
        nfs=profile["nfs"]
        if nfs:
            binding=NfsBinding(authority,profile["sourceIdentity"],
                pathlib.Path("/run/homecloud-managed-nfs")/name,
                nfs["export"],nfs["filesystemRoot"],nfs["rootHandleSha256"],nfs["markerSha256"])
            binding.verify_source()
        else:
            binding=LocalBinding(authority,profile["sourceIdentity"])
        tls=server_context(protected_file(cfg/"server.pem"),protected_file(cfg/"server.key"),
                           protected_file(cfg/"client-ca.pem"))
        server=ManagementServer((profile["listen"],profile["port"]),authority,binding,tls,
                                profile["clientCertificateSha256"])
        try: server.serve_forever()
        finally: server.server_close()
    finally: authority.close()

if __name__=="__main__":
    try: main()
    except (Rejected,OSError,ValueError):
        raise SystemExit("HomeCloud management authority unavailable") from None
