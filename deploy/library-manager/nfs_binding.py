"""Proof mapping the v2 read-only NFS catalogue to the dedicated NAS authority.

The NAS operator enrolls a loopback NFSv4.2 mount of the *same* exclusively
managed export. No matching of NFS client inode numbers to local inode numbers.
The authority resolves local descriptors; the loopback reader independently
proves the exact signed NFS filehandle and metadata observed by HomeCloud.
"""
from __future__ import annotations

import ctypes as C
import hashlib
import ipaddress
import socket
import json
import os
import re
import stat
import struct
from contextlib import contextmanager, ExitStack
from authority import (LIBC, Statx, AT_EMPTY_PATH, Rejected, below, root_fd,
                       statx, identity, fs_type, syscall_result)
from server import SHA, MAX_BATCH, binding_node

MARKER=".homecloud-nfs-source"
NFS_MAGIC=0x6969
# STATX_TYPE, MODE, NLINK, SIZE, MTIME, CTIME, MNT_ID + UID/GID.
MASK=0x17DF
FORCE_SYNC=0x2000

class Handle(C.Structure):
    _fields_=[("length",C.c_uint32),("kind",C.c_int32),("data",C.c_ubyte*128)]

def timestamp(value):
    return f"{value.sec}:{value.nsec}"

def snapshot(fd):
    if fs_type(fd)!=NFS_MAGIC or not (os.fstatvfs(fd).f_flag & os.ST_RDONLY):
        raise Rejected("not a read-only NFS descriptor")
    info=Statx()
    syscall_result(LIBC.statx(C.c_int(fd),C.c_char_p(b""),C.c_int(AT_EMPTY_PATH|FORCE_SYNC),
                              C.c_uint(MASK),C.byref(info)))
    if info.mask & MASK != MASK or not info.mnt_id:
        raise Rejected("NFS descriptor proof unavailable")
    if stat.S_ISDIR(info.mode): kind="directory"
    elif stat.S_ISREG(info.mode) and info.nlink==1: kind="file"
    else: raise Rejected("unsupported NFS entry")
    h=Handle(); h.length=128
    mount=C.c_int()
    syscall_result(LIBC.name_to_handle_at(C.c_int(fd),C.c_char_p(b""),C.byref(h),C.byref(mount),C.c_int(AT_EMPTY_PATH)))
    if not 1<=h.length<=128 or mount.value!=info.mnt_id:
        raise Rejected("NFS handle proof unavailable")
    fh=hashlib.sha256(b"nfs-fh-v1\0"+struct.pack(">i",h.kind)+bytes(h.data[:h.length])).hexdigest()
    return dict(type=kind,handle=fh,mount=info.mnt_id,size=str(info.size),
                mtime=timestamp(info.mtime),ctime=timestamp(info.ctime),
                mode=info.mode,nlink=info.nlink)

def catalogue(source,info):
    elements=["nfs-node-v1",source,info["type"],info["handle"]]
    if info["type"]=="file":
        elements.extend([info[k] for k in ("size","mtime","ctime","mode","nlink")])
    return "nfs-node-v1:"+hashlib.sha256(json.dumps(elements,separators=(",",":"),ensure_ascii=True).encode()).hexdigest()

def marker(fd):
    item=below(fd,(MARKER,),os.O_RDONLY)
    try:
        info=os.fstat(item)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or not 1<=info.st_size<=4096:
            raise Rejected("invalid source marker")
        raw=os.read(item,4097)
        if len(raw)!=info.st_size or os.read(item,1):
            raise Rejected("marker changed")
        return hashlib.sha256(raw).hexdigest()
    finally: os.close(item)

def mount_proof(root,expected_export,mount_root,mount_id):
    # Must be the exact configured loopback mount, not merely a directory
    # beneath it or a bind of an unrelated NFS source.
    found=[]
    with open("/proc/self/mountinfo",encoding="utf-8") as lines:
        for line in lines:
            fields=line.strip().split(" ")
            if fields[4].startswith(root+"/"):
                raise Rejected("nested mount in projection")
            if fields[4]==root: found.append(fields)
    if len(found)!=1: raise Rejected("projection mount unavailable")
    fields=found[0]; sep=fields.index("-")
    if (fields[0]!=str(mount_id) or fields[3]!=mount_root or
        fields[sep+1]!="nfs4" or fields[sep+2]!=expected_export):
        raise Rejected("projection binding changed")
    mount=set(fields[5].split(",")); sb=set(fields[sep+3].split(","))
    if (not {"ro","nosuid","nodev","noexec"}.issubset(mount) or "rw" in mount or
        not {"ro","hard","vers=4.2","proto=tcp","sec=sys","addr="+expected_export.split(":",1)[0],"lookupcache=none"}.issubset(sb) or
        "rw" in sb or any(x in (mount|sb) for x in ("soft","softerr","softreval","nocto"))):
        raise Rejected("unsafe loopback NFS projection")

def private_ip(value):
    try:
        addr=ipaddress.IPv4Address(value)
        return isinstance(value,str) and str(addr)==value and (
            addr.is_loopback or any(addr in ipaddress.IPv4Network(block) for block in
                ("10.0.0.0/8","172.16.0.0/12","192.168.0.0/16")))
    except (ValueError,TypeError):
        return False

def source_identity(profile):
    keys={"version","kind","key","server","exportPath","filesystemRoot",
          "minor","security","rootHandleSha256","markerSha256"}
    if (not isinstance(profile,dict) or set(profile)!=keys or
        type(profile["version"]) is not int or profile["version"]!=2 or
        profile["kind"]!="nfs4-readonly" or type(profile["minor"]) is not int or
        profile["minor"]!=2 or profile["security"]!="sys" or
        not isinstance(profile["key"],str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}",profile["key"]) or
        not private_ip(profile["server"]) or profile["exportPath"]!="/" or
        profile["filesystemRoot"]!="/" or not isinstance(profile["rootHandleSha256"],str) or
        not SHA.fullmatch(profile["rootHandleSha256"]) or not isinstance(profile["markerSha256"],str) or
        not SHA.fullmatch(profile["markerSha256"])):
        raise Rejected("management requires the exact separately enrolled v2 dedicated pseudoroot")
    items=["nfs-v1"]+[profile[k] for k in ("key","server","exportPath","filesystemRoot",
                                         "minor","security","rootHandleSha256","markerSha256")]
    return "nfs-v1:"+hashlib.sha256(json.dumps(items,separators=(",",":"),ensure_ascii=True).encode()).hexdigest()

def read_export_rows(path):
    fd=os.open(path,os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    try:
        first=os.fstat(fd)
        if not stat.S_ISREG(first.st_mode) or first.st_uid!=0 or first.st_mode&0o022:
            raise Rejected("untrusted export table")
        raw=b""
        while len(raw)<=262144:
            block=os.read(fd,min(65536,262145-len(raw)))
            if not block: break
            raw+=block
        last=os.fstat(fd)
        if len(raw)>262144 or (first.st_dev,first.st_ino,first.st_mtime_ns)!=(last.st_dev,last.st_ino,last.st_mtime_ns):
            raise Rejected("export table changed")
        rows=[]
        for line in raw.decode("utf-8").splitlines():
            if not line or line.startswith("#"): continue
            fields=line.split()
            if len(fields)<2 or not re.fullmatch(r"/[A-Za-z0-9_./-]*",fields[0]):
                raise Rejected("unsupported export table path")
            for item in fields[1:]:
                found=re.fullmatch(r"([^()]+)\(([^()]+)\)",item)
                if not found: raise Rejected("unsupported export row")
                rows.append((fields[0],found.group(1),set(found.group(2).split(","))))
        return rows
    finally: os.close(fd)

def physical(path):
    fd=root_fd(path)
    try:
        info=statx(fd)
        mount=None
        with open("/proc/self/mountinfo",encoding="utf-8") as lines:
            for line in lines:
                fields=line.strip().split(" ")
                if fields[0]==str(info.mnt_id):
                    if mount is not None: raise Rejected("ambiguous mount")
                    mount=fields
        if not mount or not all(re.fullmatch(r"/[A-Za-z0-9_./-]*",mount[i]) for i in (3,4)):
            raise Rejected("unavailable physical export path")
        if os.path.commonpath((os.path.abspath(path),mount[4]))!=mount[4]:
            raise Rejected("mount path changed")
        relative=os.path.relpath(os.path.abspath(path),mount[4])
        physical_path=os.path.normpath(os.path.join(mount[3],relative))
        return (info.dev_major,info.dev_minor),physical_path,identity(info)
    finally: os.close(fd)

def verify_exports(authority,local_address,client_address):
    target_dev,target_path,target_identity=physical(authority.root)
    if target_identity!=authority.root_id: raise Rejected("local export root changed")
    allowed={local_address,client_address}
    for path in ("/var/lib/nfs/etab","/proc/fs/nfsd/exports"):
        rows=read_export_rows(path)
        exact=set()
        for export,client,flags in rows:
            dev,span,ident=physical(export)
            overlaps=(dev==target_dev and os.path.commonpath((span,target_path)) in (span,target_path))
            if not overlaps: continue
            # Only the exact managed tree, no aliases of broader or nested
            # writable exports. Filehandle proof is separate from inode IDs.
            if (ident!=target_identity or span!=target_path or client not in allowed or
                not {"ro","sync","root_squash","fsid=0"}.issubset(flags) or
                not ("sec=sys" in flags or "sec=1" in flags) or
                any(f in flags for f in ("rw","async","no_root_squash","crossmnt","all_squash"))):
                raise Rejected("overlapping or unauthorized NFS export")
            exact.add(client)
        if exact!=allowed:
            raise Rejected("exact dedicated export is not live for both participants")

class NfsBinding:
    def __init__(self,authority,identity_label,read_root,expected_export,reader_profile,client_address):
        if source_identity(reader_profile)!=identity_label or not private_ip(client_address):
            raise Rejected("signed reader source does not match authority")
        if (not isinstance(expected_export,str) or not re.fullmatch(r"[0-9.]+:/",expected_export) or
            not re.fullmatch(r"/[A-Za-z0-9_./-]*",str(read_root))):
            raise Rejected("invalid loopback source")
        local=expected_export.split(":",1)[0]
        if not private_ip(local) or local==client_address:
            raise Rejected("independent reader address required")
        try:
            # Both signed server IPv4 and local NFS projection must be
            # addresses assigned to this NAS, never remote targets.
            for address in {local,reader_profile["server"]}:
                with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as sock:
                    sock.bind((address,0))
        except OSError as exc:
            raise Rejected("projection address is not local") from exc
        self.authority=authority
        self.source_identity=identity_label
        self.read_root=os.path.abspath(read_root)
        self.expected_export=expected_export
        self.mount_root=reader_profile["filesystemRoot"]
        self.root_handle=reader_profile["rootHandleSha256"]
        self.marker_sha=reader_profile["markerSha256"]
        self.local_address=local
        self.client_address=client_address
    def _prove(self,local,read):
        n=snapshot(read)
        if n["type"]!="directory" or n["handle"]!=self.root_handle:
            raise Rejected("NFS root changed")
        mount_proof(self.read_root,self.expected_export,self.mount_root,n["mount"])
        verify_exports(self.authority,self.local_address,self.client_address)
        if marker(local)!=self.marker_sha or marker(read)!=self.marker_sha:
            raise Rejected("source marker changed")
        return n["mount"]
    @contextmanager
    def _roots(self):
        with self.authority._lock,self.authority._verified() as (local,mount),ExitStack() as stack:
            read=root_fd(self.read_root);stack.callback(os.close,read)
            rm=self._prove(local,read)
            yield local,mount,read,rm
            self.authority._check_root(local,mount)
            if self._prove(local,read)!=rm:
                raise Rejected("NFS source changed")
    def verify_source(self):
        with self._roots(): pass
    def resolve(self,body):
        if (not isinstance(body,dict) or set(body)!={"sourceIdentity","nodes"} or
            body["sourceIdentity"]!=self.source_identity or not isinstance(body["nodes"],list) or
            not 1<=len(body["nodes"])<=MAX_BATCH):
            raise Rejected("invalid binding request")
        nodes=[binding_node(n) for n in body["nodes"]]
        if len({n[0] for n in nodes})!=len(nodes): raise Rejected("duplicate binding")
        identities=[]
        with self._roots() as (local,lm,read,rm):
            for path,kind,expected in nodes:
                with ExitStack() as stack:
                    lr=below(local,path,os.O_PATH); stack.callback(os.close,lr)
                    rr=below(read,path,os.O_PATH); stack.callback(os.close,rr)
                    native=statx(lr)
                    self.authority._exclusive_object(native,lm)
                    observed=snapshot(rr)
                    if observed["mount"]!=rm or (observed["type"]=="directory")!=(kind=="folder"):
                        raise Rejected("NFS kind/mount changed")
                    # Source mapping is pinned by operator export, root FH and
                    # common marker; compare both exact pathname observations.
                    # Never infer native identity from client inode numbers.
                    if stat.S_ISDIR(native.mode)!=(kind=="folder") or (native.mode!=observed["mode"]):
                        raise Rejected("local presentation diverged")
                    if path and kind=="file" and (str(native.size)!=observed["size"] or
                        timestamp(native.mtime)!=observed["mtime"] or timestamp(native.ctime)!=observed["ctime"] or
                        native.nlink!=observed["nlink"]):
                        raise Rejected("file metadata diverged")
                    if (catalogue(self.source_identity,observed) if path else self.source_identity)!=expected:
                        raise Rejected("NFS catalogue identity changed")
                    identities.append(identity(native))
        return dict(sourceIdentity=self.source_identity,identities=identities)
