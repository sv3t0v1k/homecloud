"""Single-writer Linux namespace authority. No generic filesystem or shell API.

Run only for a host-enrolled, exclusively managed ext4/XFS directory.
The coordinator authenticates and authorizes each exact request. It cannot
configure the root or journal via the wire. This module is not a network server.
"""
from __future__ import annotations

import ctypes as C
import errno
import fcntl
import hashlib
import hmac
import time
import json
import os
import pathlib
import re
import sqlite3
import stat
import threading
import uuid
from contextlib import contextmanager, ExitStack

TRASH = ".homecloud-management-trash"
PREFIX = ".homecloud-"
FS_MAGIC = {0xEF53, 0x58465342}  # ext4 and XFS; exact mount fstype also verified
SYS_OPENAT2 = 437  # Linux x86_64/aarch64
RESOLVE_NO_XDEV = 0x01
RESOLVE_NO_MAGICLINKS = 0x02
RESOLVE_NO_SYMLINKS = 0x04
RESOLVE_BENEATH = 0x08
AT_FDCWD = -100
AT_EMPTY_PATH = 0x1000
AT_SYMLINK_FOLLOW = 0x400
STATX_MASK = 0x1FFF  # basic + birth time + mount id
LIBC = C.CDLL(None, use_errno=True)
LIBC.syscall.restype = C.c_long
ID_PATTERN = re.compile(r"native-v1:[0-9]+:[0-9]+:[0-9]+:[0-9]+\Z")
DECIMAL = re.compile(r"(?:0|[1-9][0-9]{0,18})\Z")
FIELDS = frozenset(("operationId", "operation", "source", "destination",
    "expectedSource", "expectedSourceParent", "expectedDestinationParent",
    "generation", "revision", "trashId"))
REPLACE_FIELDS = FIELDS | {"contentBytes", "contentSha256"}
MAX_REPLACEMENT_BYTES = 1024**3
MAX_RESUMABLE_BYTES = 2**53-1
REPLACEMENT_CHUNK_BYTES = 8*1024**2
REPLACEMENT_IDLE_SECONDS = 24*60*60
MAX_ACTIVE_REPLACEMENTS = 8
CAPTURE_METADATA_RESERVE = 64*1024**2
SHA = re.compile(r"[0-9a-f]{64}\Z")

class Rejected(Exception):
    pass

class OpenHow(C.Structure):
    _fields_ = [("flags", C.c_uint64), ("mode", C.c_uint64),
                ("resolve", C.c_uint64)]

class Timestamp(C.Structure):
    _fields_ = [("sec", C.c_int64), ("nsec", C.c_uint32), ("reserved", C.c_int32)]

class Statx(C.Structure):
    # Stable Linux statx ABI; retain padding through the full 256-byte buffer.
    _fields_ = [("mask", C.c_uint32), ("blksize", C.c_uint32), ("attributes", C.c_uint64),
        ("nlink", C.c_uint32), ("uid", C.c_uint32), ("gid", C.c_uint32),
        ("mode", C.c_uint16), ("pad", C.c_uint16), ("ino", C.c_uint64),
        ("size", C.c_uint64), ("blocks", C.c_uint64), ("attributes_mask", C.c_uint64),
        ("atime", Timestamp), ("btime", Timestamp), ("ctime", Timestamp),
        ("mtime", Timestamp), ("rdev_major", C.c_uint32), ("rdev_minor", C.c_uint32),
        ("dev_major", C.c_uint32), ("dev_minor", C.c_uint32), ("mnt_id", C.c_uint64),
        ("padding", C.c_ubyte * 104)]

def syscall_result(result):
    if result < 0:
        value = C.get_errno()
        raise OSError(value, os.strerror(value))
    return result

def open2(dirfd, path, flags, resolve):
    how = OpenHow(flags | os.O_CLOEXEC, 0, resolve)
    return syscall_result(LIBC.syscall(C.c_long(SYS_OPENAT2), C.c_int(dirfd),
        C.c_char_p(os.fsencode(path)), C.byref(how), C.c_size_t(C.sizeof(how))))

def root_fd(path):
    if not os.path.isabs(path):
        raise Rejected("root must be absolute")
    return open2(AT_FDCWD, path, os.O_RDONLY | os.O_DIRECTORY,
                 RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)

def below(fd, parts, flags):
    return open2(fd, "/".join(parts) or ".", flags,
        RESOLVE_NO_XDEV | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH)

def fs_type(fd):
    buffer = C.create_string_buffer(256)
    syscall_result(LIBC.fstatfs(C.c_int(fd), C.byref(buffer)))
    return C.c_long.from_buffer(buffer).value

def statx(fd):
    value = Statx()
    if C.sizeof(value) != 256:
        raise Rejected("bad statx ABI")
    syscall_result(LIBC.statx(C.c_int(fd), C.c_char_p(b""), C.c_int(AT_EMPTY_PATH),
                            C.c_uint(STATX_MASK), C.byref(value)))
    if (value.mask & (0x1000 | 0x800 | 0x100 | 0x2)) != (0x1000 | 0x800 | 0x100 | 0x2):
        raise Rejected("identity unavailable")
    return value

def local_fs(fd):
    observed = statx(fd)
    if fs_type(fd) not in FS_MAGIC:
        return False
    with open("/proc/self/mountinfo","rt",encoding="utf-8") as entries:
        for line in entries:
            before,sep,after=line.partition(" - ")
            if sep and before.split(" ",1)[0]==str(observed.mnt_id):
                return after.split(" ",1)[0] in ("ext4","xfs")
    return False

def identity(value):
    birth = value.btime.sec * 1_000_000_000 + value.btime.nsec
    if value.ino < 1 or birth <= 0 or value.mnt_id < 1:
        raise Rejected("unverified identity")
    return f"native-v1:{value.dev_major}:{value.dev_minor}:{value.ino}:{birth}"

def identity_at(path):
    fd = open2(AT_FDCWD, os.path.abspath(path), os.O_PATH,
              RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)
    try:
        return identity(statx(fd))
    finally:
        os.close(fd)

def known_id(value):
    return isinstance(value, str) and len(value) <= 120 and ID_PATTERN.fullmatch(value)

def valid_uuid(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except (ValueError, TypeError, AttributeError):
        return False

def user_path(value):
    if not isinstance(value, list) or not 1 <= len(value) <= 64:
        raise Rejected("invalid path")
    for item in value:
        if (not isinstance(item, str) or not item or item in (".", "..") or
            item.lower().startswith(PREFIX) or "/" in item or "\x00" in item or
            len(item.encode("utf-8")) > 255):
            raise Rejected("invalid name")
    if len("/".join(value).encode("utf-8")) >= 4096:
        raise Rejected("path exceeds limit")
    return tuple(value)

def validate(req, resumable=False):
    if not isinstance(req, dict) or set(req) != (REPLACE_FIELDS if req.get("operation") == "replace" else FIELDS):
        raise Rejected("invalid request")
    if not valid_uuid(req["operationId"]) or not valid_uuid(req["generation"]):
        raise Rejected("invalid operation identity")
    if not isinstance(req["revision"], str) or not DECIMAL.fullmatch(req["revision"]):
        raise Rejected("invalid revision")
    kind = req["operation"]
    if kind not in ("mkdir","move","trash","restore","replace"):
        raise Rejected("unknown operation")
    if kind in ("move","trash","replace"):
        src = user_path(req["source"])
        if not known_id(req["expectedSource"]) or not known_id(req["expectedSourceParent"]):
            raise Rejected("unverified source")
    else:
        src = None
        if req["source"] is not None or req["expectedSourceParent"] is not None:
            raise Rejected("unexpected source")
        if kind == "restore":
            if not known_id(req["expectedSource"]) or not valid_uuid(req["trashId"]):
                raise Rejected("unverified trash entry")
        elif req["expectedSource"] is not None:
            raise Rejected("unexpected identity")
    if kind != "restore" and req["trashId"] is not None:
        raise Rejected("unexpected trash id")
    if kind != "trash":
        dst = user_path(req["destination"])
        if not known_id(req["expectedDestinationParent"]):
            raise Rejected("unverified destination")
    else:
        dst = None
        if req["destination"] is not None or req["expectedDestinationParent"] is not None:
            raise Rejected("unexpected destination")
    if kind == "replace":
        if (src != dst or req["expectedSourceParent"] != req["expectedDestinationParent"] or
            type(req["contentBytes"]) is not int or not 0 <= req["contentBytes"] <= (MAX_RESUMABLE_BYTES if resumable else MAX_REPLACEMENT_BYTES) or
            not isinstance(req["contentSha256"],str) or not SHA.fullmatch(req["contentSha256"])):
            raise Rejected("invalid explicit replacement")
    elif src is not None and dst is not None and dst[:len(src)] == src:
        raise Rejected("move into source")
    return src, dst

class Authority:
    def __init__(self, root, journal, pinned_identity, pinned_trash_identity):
        if not known_id(pinned_identity) or not known_id(pinned_trash_identity):
            raise Rejected("missing enrollment proof")
        self.root = os.path.abspath(root)
        self.journal = os.path.abspath(journal)
        if os.path.commonpath((self.root,self.journal)) == self.root:
            raise Rejected("journal must be separate from exported root")
        self.root_id = pinned_identity
        self.trash_id = pinned_trash_identity
        self._lock = threading.RLock()
        self._closed = False
        self._active_capture = set()
        self._cancel_capture = set()
        self._verify_threads = {}
        self._verify_progress = {}
        self._verify_progress_clock = {}
        self._stopping=False
        self._allocation_lock = threading.Lock()
        with self._verified():
            pass
        jfd = root_fd(self.journal)
        try:
            self._private_dir(jfd)
            if not local_fs(jfd):
                raise Rejected("journal must be durable local filesystem")
            self.lock_fd = os.open("namespace.lock", os.O_RDWR | os.O_CREAT |
                os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=jfd)
            try:
                fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                # Private directory and process lock exclude other writers.
                self.db = sqlite3.connect(os.path.join(self.journal,"operations.sqlite3"),
                    isolation_level=None, check_same_thread=False)
                self.db.execute("PRAGMA journal_mode=DELETE")
                self.db.execute("PRAGMA synchronous=FULL")
                self.db.execute("CREATE TABLE IF NOT EXISTS operations("
                    "id TEXT PRIMARY KEY, request TEXT NOT NULL, state TEXT NOT NULL,"
                    "prepared TEXT, identity TEXT)")
                self.db.execute("CREATE TABLE IF NOT EXISTS captures("
                    "id TEXT PRIMARY KEY, request TEXT NOT NULL, state TEXT NOT NULL,"
                    "prepared TEXT, offset INTEGER NOT NULL, last_sha TEXT,"
                    "last_offset INTEGER, last_size INTEGER, updated INTEGER NOT NULL)")
                self.db.execute("CREATE TABLE IF NOT EXISTS binding(root TEXT NOT NULL, trash TEXT NOT NULL)")
                bind = self.db.execute("SELECT root,trash FROM binding").fetchall()
                if not bind:
                    self.db.execute("INSERT INTO binding VALUES(?,?)",(self.root_id,self.trash_id))
                elif bind != [(self.root_id,self.trash_id)]:
                    raise Rejected("journal binding mismatch")
                os.fsync(jfd)
            except BaseException:
                if hasattr(self,"db"):
                    self.db.close()
                os.close(self.lock_fd)
                raise
        finally:
            os.close(jfd)

    @staticmethod
    def _private_dir(fd):
        s = os.fstat(fd)
        if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.geteuid() or s.st_mode & 0o077:
            raise Rejected("directory not exclusively controlled")

    @contextmanager
    def _verified(self):
        with ExitStack() as stack:
            fd = root_fd(self.root)
            stack.callback(os.close, fd)
            if not local_fs(fd) or identity(statx(fd)) != self.root_id:
                raise Rejected("root identity or filesystem changed")
            info = os.fstat(fd)
            if info.st_uid != os.geteuid() or info.st_mode & 0o027:
                raise Rejected("managed root must exclude alternative writers and world access")
            root_mount = statx(fd).mnt_id
            trash = below(fd,(TRASH,),os.O_RDONLY | os.O_DIRECTORY)
            stack.callback(os.close,trash)
            ts = statx(trash)
            if identity(ts) != self.trash_id or ts.mnt_id != root_mount:
                raise Rejected("trash identity changed")
            self._private_dir(trash)
            yield fd, root_mount

    def close(self):
        with self._lock:
            threads=list(self._verify_threads.items())
            self._stopping=True
        # Background verification cooperatively stops between bounded reads.
        for _,thread in threads: thread.join()
        with self._lock:
            if not self._closed:
                self.db.close()
                os.close(self.lock_fd)
                self._closed=True

    def _check_root(self, fd, mount):
        # A concurrent mount/path replacement cannot silently move operations
        # to a different root. Every mutation also verifies descriptor ancestry.
        with self._verified() as (fresh, fresh_mount):
            if fresh_mount != mount or statx(fd).mnt_id != fresh_mount or identity(statx(fresh)) != identity(statx(fd)):
                raise Rejected("root replaced")

    @staticmethod
    def _exclusive_object(info, mount):
        if info.mnt_id != mount or info.uid != os.geteuid() or info.mode & 0o022:
            raise Rejected("object outside exclusive writer control")
        if not stat.S_ISDIR(info.mode) and (not stat.S_ISREG(info.mode) or info.nlink != 1):
            raise Rejected("unsupported object")

    @classmethod
    def _parent(cls, stack, fd, mount, path, expected):
        p = below(fd,(),os.O_RDONLY | os.O_DIRECTORY)
        stack.callback(os.close,p)
        cls._exclusive_object(statx(p),mount)
        for part in path:
            p = below(p,(part,),os.O_RDONLY | os.O_DIRECTORY)
            stack.callback(os.close,p)
            cls._exclusive_object(statx(p),mount)
        if identity(statx(p)) != expected:
            raise Rejected("parent identity changed")
        return p

    @classmethod
    def _entry(cls, parent, name, mount, expected=None):
        try:
            fd = below(parent,(name,),os.O_PATH)
        except FileNotFoundError:
            return None
        try:
            value = statx(fd)
            cls._exclusive_object(value,mount)
            actual = identity(value)
            if expected is not None and actual != expected:
                raise Rejected("source identity changed")
            return actual
        finally:
            os.close(fd)

    @classmethod
    def _verify_tree(cls,parent,name,mount):
        # A directory move must not relocate special files, symlinks,
        # additional mounts, unrelated hardlinks or hidden control paths.
        initial = below(parent,(name,),os.O_PATH)
        try:
            info=statx(initial)
            cls._exclusive_object(info,mount)
            if not stat.S_ISDIR(info.mode):
                return
        finally:
            os.close(initial)
        count=0
        def walk(directory,depth):
            nonlocal count
            if depth>64:
                raise Rejected("tree depth limit")
            with os.scandir(directory) as children:
                for child in children:
                    count+=1
                    if count>50_000:
                        raise Rejected("tree size limit")
                    user_path([child.name])
                    item=below(directory,(child.name,),os.O_PATH)
                    try:
                        si=statx(item)
                        cls._exclusive_object(si,mount)
                        if stat.S_ISDIR(si.mode):
                            opened=below(directory,(child.name,),os.O_RDONLY | os.O_DIRECTORY)
                            try:
                                if identity(statx(opened)) != identity(si):
                                    raise Rejected("subtree changed")
                                walk(opened,depth+1)
                            finally:
                                os.close(opened)
                    finally:
                        os.close(item)
        directory=below(parent,(name,),os.O_RDONLY | os.O_DIRECTORY)
        try:
            if identity(statx(directory))!=identity(info):
                raise Rejected("directory changed")
            walk(directory,1)
        finally:
            os.close(directory)

    def _response(self, operation_id, state, value=None):
        return dict(operationId=operation_id,state=state,identity=value)

    def _get(self, operation_id):
        return self.db.execute("SELECT request,state,prepared,identity FROM operations WHERE id=?",
                               (operation_id,)).fetchone()

    def _finish(self, operation_id, state, value=None):
        self.db.execute("UPDATE operations SET state=?,identity=? WHERE id=?",
                        (state,value,operation_id))
        return self._response(operation_id,state,value)

    def _initial_finish(self, operation_id, encoded, state):
        self.db.execute("INSERT INTO operations VALUES(?,?,?,NULL,NULL)",
                        (operation_id,encoded,state))
        return self._response(operation_id,state)

    def _settle_replacement(self, operation_id, prepared):
        # Never replay the exchange. The stage lives at its final recoverable
        # trash identifier, so no additional destructive namespace step exists.
        try:
            with self._verified() as (fd,mount), ExitStack() as stack:
                src = prepared["src"]
                sp = self._parent(stack,fd,mount,src[:-1],prepared["sp"])
                tp = self._parent(stack,fd,mount,[TRASH],self.trash_id)
                observed = self._entry(sp,src[-1],mount)
                private = self._entry(tp,operation_id,mount)
                old,new = prepared["original"],prepared["identity"]
                self._check_root(fd,mount)
                if prepared["replacementPhase"]=="ready" and observed==new and private==old:
                    os.fsync(sp); os.fsync(tp)
                    return self._finish(operation_id,"done",new)
                if observed==old and private in (new,None):
                    # Only an unexchanged synthetic stage may be removed.
                    if private==new:
                        if self._entry(tp,operation_id,mount,new)!=new:
                            raise Rejected("stage changed")
                        os.unlink(operation_id,dir_fd=tp)
                        os.fsync(tp)
                    return self._finish(operation_id,"rejected")
        except (OSError,Rejected):
            pass
        return self._finish(operation_id,"ambiguous")

    def _settle(self, operation_id, prepared):
        """Reconcile by exact identities only. Never replay a mutation."""
        if "replacementPhase" in prepared:
            return self._settle_replacement(operation_id,prepared)
        try:
            with self._verified() as (fd,mount), ExitStack() as stack:
                src,dst = prepared["src"],prepared["dst"]
                sp = self._parent(stack,fd,mount,src[:-1],prepared["sp"])
                dp = self._parent(stack,fd,mount,dst[:-1],prepared["dp"])
                actual_src = self._entry(sp,src[-1],mount)
                actual_dst = self._entry(dp,dst[-1],mount)
                self._check_root(fd,mount)
                value = prepared["identity"]
                if actual_src is None and actual_dst == value:
                    os.fsync(sp)
                    os.fsync(dp)
                    return self._finish(operation_id,"done",value)
                if actual_src == value and actual_dst != value:
                    # An interrupted/no-effect operation is never retried.
                    return self._finish(operation_id,"conflict" if actual_dst else "rejected")
        except (OSError,Rejected):
            pass
        return self._finish(operation_id,"ambiguous")

    def inspect(self, operation_id):
        if not valid_uuid(operation_id):
            return self._response(operation_id,"rejected")
        with self._lock:
            row = self._get(operation_id)
            if row is None:
                # A request may be delayed or not yet durably admitted. Absence
                # is never a terminal rejection after a lost response.
                return self._response(operation_id,"pending")
            _,state,prepared,value = row
            if state=="staged":
                return self._response(operation_id,"pending")
            if state in ("pending","ambiguous") and prepared:
                return self._settle(operation_id,json.loads(prepared))
            return self._response(operation_id,state,value)

    def seal(self, req):
        """Close a never-admitted ID durably, without touching user data.

        The trusted coordinator supplies its exact persisted request. If an
        earlier execute was delayed, serialization makes either execution or
        this tombstone win; a replay cannot publish after this response.
        """
        operation_id=req.get("operationId") if isinstance(req,dict) else None
        try:
            validate(req,resumable=True)
            encoded=json.dumps(req,sort_keys=True,ensure_ascii=True,separators=(",",":"))
        except (Rejected,UnicodeError,TypeError):
            return self._response(operation_id,"ambiguous")
        with self._lock:
            prior=self._get(operation_id)
            if prior:
                if prior[0]!=encoded:
                    return self._response(operation_id,"ambiguous")
                if prior[1]=="staged" and prior[2]:
                    return self._settle(operation_id,json.loads(prior[2]))
                return self.inspect(operation_id)
            return self._initial_finish(operation_id,encoded,"rejected")

    @staticmethod
    def _replacement_metadata(value):
        return [value.size,value.mode,value.uid,value.gid,value.nlink,
                value.ctime.sec,value.ctime.nsec,value.mtime.sec,value.mtime.nsec]

    @classmethod
    def _open_replacement_file(cls, parent, name, mount, expected, writable=False):
        # Prove a regular isolated inode with O_PATH before opening for data;
        # never open a possibly substituted FIFO/device for read effects.
        reference=below(parent,(name,),os.O_PATH)
        try:
            info=statx(reference)
            cls._exclusive_object(info,mount)
            if not stat.S_ISREG(info.mode) or identity(info)!=expected:
                raise Rejected("replacement file identity changed")
            opened=os.open(f"/proc/self/fd/{reference}",(os.O_RDWR if writable else os.O_RDONLY)|os.O_NONBLOCK|os.O_CLOEXEC)
            try:
                verified=statx(opened);cls._exclusive_object(verified,mount)
                if identity(verified)!=expected or not stat.S_ISREG(verified.mode):
                    raise Rejected("replacement descriptor changed")
                return opened
            except BaseException:
                os.close(opened);raise
        finally:os.close(reference)

    @staticmethod
    def _link_stage(output,tp,operation_id):
        # An unnamed O_TMPFILE has no recoverable directory entry until its
        # exact native identity has been durably journaled. Descriptor-relative
        # linkat through self fd works without broadening the writer's caps.
        syscall_result(LIBC.linkat(C.c_int(AT_FDCWD),
            C.c_char_p(os.fsencode(f"/proc/self/fd/{output}")),C.c_int(tp),
            C.c_char_p(os.fsencode(operation_id)),C.c_int(AT_SYMLINK_FOLLOW)))

    @staticmethod
    def _capture_response(operation_id,state,offset=0,value=None):
        return dict(operationId=operation_id,state=state,offset=offset,identity=value)

    def _capture(self, operation_id):
        return self.db.execute("SELECT request,state,prepared,offset,last_sha,last_offset,last_size,updated FROM captures WHERE id=?", (operation_id,)).fetchone()

    @staticmethod
    def _encode(req):
        return json.dumps(req,sort_keys=True,ensure_ascii=True,separators=(",",":"))

    def _capture_state(self, operation_id,row):
        if not row: return self._capture_response(operation_id,"missing")
        return self._capture_response(operation_id,row[1],row[3],
            json.loads(row[2])["identity"] if row[2] and row[1]=="captured" else None)

    def _discard_capture(self, operation_id,row):
        # The capture record is never eligible for publication itself. The
        # operation journal, if present, owns reconciliation instead.
        journal=self._get(operation_id)
        if journal and journal[1]=="done":
            # Never remove the old user inode now stored in protected trash.
            self.db.execute("UPDATE captures SET state='finished' WHERE id=?",(operation_id,))
            return self._capture_response(operation_id,"finished")
        if journal and journal[1]!="rejected":
            return self._capture_response(operation_id,"pending")
        try:
            if row[2]:
                prepared=json.loads(row[2])
                with self._verified() as (fd,mount), ExitStack() as stack:
                    tp=self._parent(stack,fd,mount,[TRASH],self.trash_id)
                    found=self._entry(tp,operation_id,mount)
                    if found is not None:
                        if found!=prepared["identity"]: raise Rejected("capture identity changed")
                        os.unlink(operation_id,dir_fd=tp);os.fsync(tp)
            self.db.execute("UPDATE captures SET state='cancelled',updated=? WHERE id=?",(int(time.time()),operation_id))
            return self._capture_response(operation_id,"cancelled")
        except (OSError,Rejected):
            self.db.execute("UPDATE captures SET state='blocked' WHERE id=?",(operation_id,))
            return self._capture_response(operation_id,"blocked")

    def _expire_captures(self):
        for (operation_id,) in self.db.execute("SELECT id FROM captures WHERE state IN ('allocating','receiving','captured','blocked') AND updated<?",(int(time.time())-REPLACEMENT_IDLE_SECONDS,)).fetchall():
            if operation_id not in self._active_capture:
                self._discard_capture(operation_id,self._capture(operation_id))

    def replacement_status(self, operation_id):
        with self._lock:
            self._expire_captures()
            if not valid_uuid(operation_id): return self._capture_response(operation_id,"missing")
            row=self._capture(operation_id)
            if row and row[1]=="allocating" and operation_id not in self._active_capture:
                return self._discard_capture(operation_id,row)
            if self._get(operation_id): return self._capture_response(operation_id,"pending")
            if operation_id in self._verify_threads and row and row[1]=="receiving":
                state="verifying" if time.monotonic()-self._verify_progress_clock.get(operation_id,0)<300 else "blocked"
                return self._capture_response(operation_id,state,self._verify_progress.get(operation_id,0))
            return self._capture_state(operation_id,row)

    def begin_replacement(self, req):
        operation_id=req.get("operationId") if isinstance(req,dict) else None
        try:
            src,_=validate(req,resumable=True)
            if req["operation"]!="replace": raise Rejected("invalid capture")
            encoded=self._encode(req)
        except (Rejected,UnicodeError,TypeError):
            return self._capture_response(operation_id,"rejected")
        with self._lock:
            self._expire_captures()
            if self._get(operation_id): return self._capture_response(operation_id,"pending")
            prior=self._capture(operation_id)
            if prior:
                if prior[0]!=encoded: return self._capture_response(operation_id,"rejected")
                return self.replacement_status(operation_id)
            active=self.db.execute("SELECT request FROM captures WHERE state IN ('allocating','receiving','captured','blocked')").fetchall()
            if len(active)>=MAX_ACTIVE_REPLACEMENTS or any(json.loads(r[0])["expectedSource"]==req["expectedSource"] for r in active):
                return self._capture_response(operation_id,"busy")
            self.db.execute("INSERT INTO captures VALUES(?,?,'allocating',NULL,0,NULL,NULL,NULL,?)",(operation_id,encoded,int(time.time())))
            self._active_capture.add(operation_id)
        try:
            with self._verified() as (fd,mount), ExitStack() as stack:
                sp=self._parent(stack,fd,mount,src[:-1],req["expectedSourceParent"])
                tp=self._parent(stack,fd,mount,[TRASH],self.trash_id)
                original=self._open_replacement_file(sp,src[-1],mount,req["expectedSource"]);stack.callback(os.close,original)
                old=statx(original)
                if old.mode & 0o7000 or os.listxattr(original): raise Rejected("unsupported metadata")
                if self._entry(tp,operation_id,mount) is not None: raise Rejected("private stage conflict")
                output=os.open(".",os.O_RDWR|os.O_TMPFILE|os.O_CLOEXEC,0o600,dir_fd=tp);stack.callback(os.close,output)
                created=statx(output)
                if created.mnt_id!=mount or created.uid!=os.geteuid() or created.nlink!=0 or not stat.S_ISREG(created.mode) or os.listxattr(output): raise Rejected("unverified capture")
                value=identity(created); size=req["contentBytes"]
                # Serialize only physical reservation, not namespace operations
                # or capture chunks. Never consume the last metadata headroom.
                with self._allocation_lock:
                    fs=os.fstatvfs(output)
                    if size+CAPTURE_METADATA_RESERVE>fs.f_bavail*fs.f_frsize: raise Rejected("insufficient free space")
                    if size: os.posix_fallocate(output,0,size)
                    os.fsync(output)
                allocated=statx(output)
                if allocated.size!=size or allocated.blocks*512<size: raise Rejected("capture not physically reserved")
                prepared=dict(src=src,sp=req["expectedSourceParent"],original=identity(old),identity=value,originalMetadata=self._replacement_metadata(old),replacementPhase="staging")
                self._check_root(fd,mount)
                with self._lock:
                    if operation_id in self._cancel_capture:raise Rejected("capture cancelled")
                    self.db.execute("UPDATE captures SET prepared=? WHERE id=?",(self._encode(prepared),operation_id))
                    self._link_stage(output,tp,operation_id)
                    if self._entry(tp,operation_id,mount,value)!=value: raise Rejected("capture identity changed")
                    os.fsync(tp)
                    self.db.execute("UPDATE captures SET state='receiving',updated=? WHERE id=?",(int(time.time()),operation_id))
                    return self._capture_response(operation_id,"receiving")
        except (OSError,Rejected,UnicodeError):
            with self._lock:return self._discard_capture(operation_id,self._capture(operation_id))
        finally:
            with self._lock:
                self._active_capture.discard(operation_id)
                self._cancel_capture.discard(operation_id)

    def append_replacement(self,operation_id,offset,sha,data):
        if not valid_uuid(operation_id) or type(offset) is not int or offset<0 or not isinstance(sha,str) or not SHA.fullmatch(sha) or not isinstance(data,bytes) or not 1<=len(data)<=REPLACEMENT_CHUNK_BYTES or not hmac.compare_digest(hashlib.sha256(data).hexdigest(),sha):
            return self._capture_response(operation_id,"rejected")
        with self._lock:
            self._expire_captures()
            row=self._capture(operation_id)
            if not row or row[1]!="receiving": return self._capture_state(operation_id,row)
            if operation_id in self._active_capture: return self._capture_response(operation_id,"busy",row[3])
            if (offset,sha,len(data))==(row[5],row[4],row[6]):
                return self._capture_response(operation_id,"receiving",row[3])
            if offset!=row[3] or offset+len(data)>json.loads(row[0])["contentBytes"]:
                return self._capture_response(operation_id,"conflict",row[3])
            if len(data)!=min(REPLACEMENT_CHUNK_BYTES,json.loads(row[0])["contentBytes"]-offset):
                return self._capture_response(operation_id,"conflict",row[3])
            self._active_capture.add(operation_id)
        try:
            prepared=json.loads(row[2])
            with self._verified() as (fd,mount), ExitStack() as stack:
                tp=self._parent(stack,fd,mount,[TRASH],self.trash_id)
                output=self._open_replacement_file(tp,operation_id,mount,prepared["identity"],writable=True);stack.callback(os.close,output)
                si=statx(output);size=json.loads(row[0])["contentBytes"]
                if si.size!=size or si.blocks*512<size or si.mode & 0o777!=0o600 or os.listxattr(output): raise Rejected("capture changed")
                written=0
                while written<len(data):
                    n=os.pwrite(output,data[written:],offset+written)
                    if n<=0:raise Rejected("capture write failed")
                    written+=n
                os.fsync(output)
                self._check_root(fd,mount)
                with self._lock:
                    if operation_id in self._cancel_capture:return self._discard_capture(operation_id,row)
                    self.db.execute("UPDATE captures SET offset=?,last_sha=?,last_offset=?,last_size=?,updated=? WHERE id=?",(offset+len(data),sha,offset,len(data),int(time.time()),operation_id))
                    return self._capture_response(operation_id,"receiving",offset+len(data))
        except (OSError,Rejected):
            with self._lock:return self._capture_response(operation_id,"conflict",row[3])
        finally:
            with self._lock:
                self._active_capture.discard(operation_id)
                self._cancel_capture.discard(operation_id)

    def start_verify_replacement(self, operation_id):
        # Long readback is server-side; HTTP connection lifetime is irrelevant.
        with self._lock:
            self._expire_captures()
            row=self._capture(operation_id)
            if not row or row[1]!="receiving":return self._capture_state(operation_id,row)
            if operation_id in self._verify_threads:return self._capture_response(operation_id,"verifying",self._verify_progress.get(operation_id,0))
            if operation_id in self._active_capture:return self._capture_response(operation_id,"busy",row[3])
            if row[3]!=json.loads(row[0])["contentBytes"]:return self._capture_response(operation_id,"conflict",row[3])
            self._active_capture.add(operation_id)
            def work():
                try:self.verify_replacement(operation_id,background=True)
                finally:
                    with self._lock:
                        self._verify_threads.pop(operation_id,None)
                        self._verify_progress.pop(operation_id,None)
                        self._verify_progress_clock.pop(operation_id,None)
                        self._active_capture.discard(operation_id)
                        self._cancel_capture.discard(operation_id)
            thread=threading.Thread(target=work,daemon=False)
            self._verify_threads[operation_id]=thread
            self._verify_progress[operation_id]=0
            self._verify_progress_clock[operation_id]=time.monotonic()
            try:thread.start()
            except BaseException:
                self._verify_threads.pop(operation_id,None);self._verify_progress.pop(operation_id,None);self._verify_progress_clock.pop(operation_id,None);self._active_capture.discard(operation_id);raise
            return self._capture_response(operation_id,"verifying",0)

    def verify_replacement(self, operation_id, background=False):
        with self._lock:
            self._expire_captures()
            row=self._capture(operation_id)
            if not row or row[1]!="receiving":return self._capture_state(operation_id,row)
            if operation_id in self._active_capture and not background:return self._capture_response(operation_id,"busy",row[3])
            req=json.loads(row[0]);prepared=json.loads(row[2]);size=req["contentBytes"]
            if row[3]!=size:return self._capture_response(operation_id,"conflict",row[3])
            self._active_capture.add(operation_id)
        try:
            with self._verified() as (fd,mount), ExitStack() as stack:
                tp=self._parent(stack,fd,mount,[TRASH],self.trash_id)
                output=self._open_replacement_file(tp,operation_id,mount,prepared["identity"],writable=True);stack.callback(os.close,output)
                si=statx(output)
                if si.size!=size or si.blocks*512<size or os.listxattr(output):raise Rejected("capture changed")
                checksum=hashlib.sha256();remaining=size
                while remaining:
                    with self._lock:
                        if operation_id in self._cancel_capture:raise Rejected("capture cancelled")
                        if background and self._stopping:return self._capture_response(operation_id,"receiving",row[3])
                    data=os.read(output,min(remaining,1024**2))
                    if not data:raise Rejected("capture incomplete")
                    checksum.update(data);remaining-=len(data)
                    if background:
                        with self._lock:
                            self._verify_progress[operation_id]=size-remaining
                            self._verify_progress_clock[operation_id]=time.monotonic()
                if not hmac.compare_digest(checksum.hexdigest(),req["contentSha256"]):raise Rejected("capture hash mismatch")
                self._check_root(fd,mount)
                prepared["stageMetadata"]=self._replacement_metadata(statx(output))
                with self._lock:
                    if operation_id in self._cancel_capture:raise Rejected("capture cancelled")
                    if background and self._stopping:return self._capture_response(operation_id,"receiving",row[3])
                    self.db.execute("UPDATE captures SET prepared=?,state='captured',updated=? WHERE id=?",(self._encode(prepared),int(time.time()),operation_id))
                    return self._capture_response(operation_id,"captured",size,prepared["identity"])
        except (OSError,Rejected):
            with self._lock:return self._discard_capture(operation_id,row)
        finally:
            with self._lock:
                self._active_capture.discard(operation_id)
                self._cancel_capture.discard(operation_id)

    def cancel_replacement(self,operation_id):
        with self._lock:
            row=self._capture(operation_id)
            if not row:
                if not valid_uuid(operation_id):return self._capture_response(operation_id,"missing")
                if self._get(operation_id):return self._capture_response(operation_id,"pending")
                self.db.execute("INSERT INTO captures VALUES(?,'{}','cancelled',NULL,0,NULL,NULL,NULL,?)",(operation_id,int(time.time())))
                return self._capture_response(operation_id,"cancelled")
            if operation_id in self._active_capture:
                self._cancel_capture.add(operation_id)
                return self._capture_response(operation_id,"busy",row[3])
            return self._discard_capture(operation_id,row)

    def commit_resumable_replacement(self,req,stage_identity):
        operation_id=req.get("operationId") if isinstance(req,dict) else None
        try:
            validate(req,resumable=True)
            if req["operation"]!="replace" or not known_id(stage_identity):raise Rejected("invalid commit")
        except (Rejected,UnicodeError,TypeError):return self._response(operation_id,"rejected")
        with self._lock:
            prior=self._get(operation_id)
            if prior:
                if prior[0]!=self._encode(req):return self._response(operation_id,"ambiguous")
                return self.inspect(operation_id)
            row=self._capture(operation_id)
            if not row or row[1]!="captured" or operation_id in self._active_capture:return self._response(operation_id,"pending")
            stored=json.loads(row[0]);prepared=json.loads(row[2])
            # Revision may advance for unrelated operations; the original path,
            # exact source identity, parent, generation and digest cannot.
            if any(stored[k]!=req[k] for k in stored if k not in ("revision","generation")) or prepared["identity"]!=stage_identity:return self._response(operation_id,"rejected")
            if self.db.execute("SELECT 1 FROM operations WHERE state IN ('pending','ambiguous','staged') LIMIT 1").fetchone():return self._response(operation_id,"pending")
            try:
                with self._verified() as (fd,mount), ExitStack() as stack:
                    tp=self._parent(stack,fd,mount,[TRASH],self.trash_id)
                    stage=self._open_replacement_file(tp,operation_id,mount,stage_identity,writable=True);stack.callback(os.close,stage)
                    if self._replacement_metadata(statx(stage))!=prepared["stageMetadata"] or os.listxattr(stage):raise Rejected("capture changed")
                    os.fchown(stage,-1,prepared["originalMetadata"][3]);os.fchmod(stage,prepared["originalMetadata"][1]&0o777)
                    if os.listxattr(stage):raise Rejected("unhandled staged metadata")
                    os.fsync(stage)
                    prepared["stageMetadata"]=self._replacement_metadata(statx(stage));prepared["replacementPhase"]="staged"
                    self.db.execute("BEGIN IMMEDIATE")
                    try:
                        self.db.execute("INSERT INTO operations VALUES(?,?,'staged',?,NULL)",(operation_id,self._encode(req),self._encode(prepared)))
                        self.db.execute("UPDATE captures SET state='committing' WHERE id=?",(operation_id,))
                        self.db.execute("COMMIT")
                    except BaseException:self.db.execute("ROLLBACK");raise
                result=self.commit_replacement(req,stage_identity,resumable=True)
                self.db.execute("UPDATE captures SET state='finished' WHERE id=?",(operation_id,))
                return result
            except (OSError,Rejected):
                self._discard_capture(operation_id,row)
                return self._response(operation_id,"rejected")

    def stage_replacement(self, req, body):
        operation_id=req.get("operationId") if isinstance(req,dict) else None
        try:
            src,_=validate(req)
            if req["operation"]!="replace" or body is None: raise Rejected("replacement stream required")
            encoded=json.dumps(req,sort_keys=True,ensure_ascii=True,separators=(",",":"))
        except (Rejected,UnicodeError,TypeError):
            return self._response(operation_id,"rejected")
        with self._lock:
            prior=self._get(operation_id)
            if self._capture(operation_id):return self._response(operation_id,"rejected")
            if prior:
                if prior[0]!=encoded: return self._response(operation_id,"rejected")
                if prior[1]=="staged": return self._response(operation_id,"staged",json.loads(prior[2])["identity"])
                return self.inspect(operation_id)
            if self.db.execute("SELECT 1 FROM operations WHERE state IN ('pending','ambiguous','staged') LIMIT 1").fetchone():
                return self._response(operation_id,"pending")
            return self._stage_replacement(req,src,encoded,body)

    def _stage_replacement(self, req, src, encoded, body):
        operation_id=req["operationId"]
        try:
            with self._verified() as (fd,mount), ExitStack() as stack:
                parent_id=req["expectedSourceParent"]
                sp=self._parent(stack,fd,mount,src[:-1],parent_id)
                tp=self._parent(stack,fd,mount,[TRASH],self.trash_id)
                original=self._open_replacement_file(sp,src[-1],mount,req["expectedSource"])
                stack.callback(os.close,original)
                old=statx(original)
                self._exclusive_object(old,mount)
                if (not stat.S_ISREG(old.mode) or identity(old)!=req["expectedSource"] or
                    old.mode & 0o7000 or os.listxattr(original)):
                    raise Rejected("replacement target or extended access metadata unavailable")
                if self._entry(tp,operation_id,mount) is not None:
                    raise Rejected("private stage conflict")
                output=os.open(".",os.O_RDWR|os.O_TMPFILE|os.O_CLOEXEC,0o600,dir_fd=tp)
                stack.callback(os.close,output)
                created=statx(output)
                if (created.mnt_id!=mount or created.uid!=os.geteuid() or created.nlink!=0 or
                    not stat.S_ISREG(created.mode) or os.listxattr(output)):
                    raise Rejected("unverified unnamed stage")
                new=identity(created)
                prepared=dict(src=src,sp=parent_id,original=identity(old),identity=new,
                    originalMetadata=self._replacement_metadata(old),replacementPhase="staging")
                # Journal exact identity before making a directory link visible.
                self.db.execute("INSERT INTO operations VALUES(?,?, 'pending', ?, NULL)",
                    (operation_id,encoded,json.dumps(prepared,separators=(",",":"))))
                self._link_stage(output,tp,operation_id)
                if self._entry(tp,operation_id,mount,new)!=new: raise Rejected("private stage changed")
                os.fsync(tp)
                digest=hashlib.sha256(); remaining=req["contentBytes"]
                deadline=time.monotonic()+120
                while remaining:
                    if time.monotonic()>deadline: raise Rejected("replacement capture timed out")
                    chunk=body.read(min(remaining,1024*1024))
                    if not isinstance(chunk,bytes) or not chunk or len(chunk)>remaining:
                        raise Rejected("replacement body incomplete")
                    digest.update(chunk)
                    written=0
                    while written<len(chunk):
                        n=os.write(output,chunk[written:])
                        if n<=0: raise Rejected("failed stage write")
                        written+=n
                    remaining-=len(chunk)
                if not hmac.compare_digest(digest.hexdigest(),req["contentSha256"]):
                    raise Rejected("replacement digest mismatched")
                os.fchown(output,-1,old.gid)
                os.fchmod(output,old.mode & 0o777)
                if os.listxattr(output): raise Rejected("unhandled staged access metadata")
                os.fsync(output)
                staged=statx(output)
                if identity(staged)!=new or staged.size!=req["contentBytes"]:
                    raise Rejected("staged replacement changed")
                os.lseek(output,0,os.SEEK_SET)
                readback=hashlib.sha256(); remaining=req["contentBytes"]
                while remaining:
                    if time.monotonic()>deadline: raise Rejected("replacement verification timed out")
                    chunk=os.read(output,min(remaining,1024*1024))
                    if not chunk: raise Rejected("staged replacement incomplete")
                    readback.update(chunk); remaining-=len(chunk)
                if not hmac.compare_digest(readback.hexdigest(),req["contentSha256"]):
                    raise Rejected("staged replacement failed verification")
                self._check_root(fd,mount)
                prepared["replacementPhase"]="staged"
                prepared["stageMetadata"]=self._replacement_metadata(statx(output))
                self.db.execute("UPDATE operations SET prepared=?,state='staged' WHERE id=?",
                    (json.dumps(prepared,separators=(",",":")),operation_id))
                return self._response(operation_id,"staged",new)
        except (OSError,Rejected,UnicodeError):
            prior=self._get(operation_id)
            if prior and prior[2]: return self._settle(operation_id,json.loads(prior[2]))
            return self._initial_finish(operation_id,encoded,"rejected")

    def commit_replacement(self, req, stage_identity, resumable=False):
        operation_id=req.get("operationId") if isinstance(req,dict) else None
        try:
            src,_=validate(req,resumable=resumable)
            if req["operation"]!="replace" or not known_id(stage_identity): raise Rejected("invalid commit")
            encoded=json.dumps(req,sort_keys=True,ensure_ascii=True,separators=(",",":"))
        except (Rejected,UnicodeError,TypeError): return self._response(operation_id,"rejected")
        with self._lock:
            prior=self._get(operation_id)
            if not prior: return self._response(operation_id,"pending")
            if prior[0]!=encoded: return self._response(operation_id,"ambiguous")
            if prior[1]!="staged": return self.inspect(operation_id)
            prepared=json.loads(prior[2])
            if prepared["identity"]!=stage_identity: return self._response(operation_id,"ambiguous")
            try:
                with self._verified() as (fd,mount), ExitStack() as stack:
                    sp=self._parent(stack,fd,mount,src[:-1],prepared["sp"])
                    tp=self._parent(stack,fd,mount,[TRASH],self.trash_id)
                    oldfd=self._open_replacement_file(sp,src[-1],mount,prepared["original"]);stack.callback(os.close,oldfd)
                    newfd=self._open_replacement_file(tp,operation_id,mount,stage_identity);stack.callback(os.close,newfd)
                    old,new=statx(oldfd),statx(newfd)
                    self._exclusive_object(old,mount);self._exclusive_object(new,mount)
                    if (not stat.S_ISREG(old.mode) or not stat.S_ISREG(new.mode) or
                        identity(old)!=prepared["original"] or identity(new)!=stage_identity or
                        self._replacement_metadata(old)!=prepared["originalMetadata"] or
                        self._replacement_metadata(new)!=prepared["stageMetadata"] or
                        os.listxattr(oldfd) or os.listxattr(newfd) or
                        self._entry(sp,src[-1],mount,prepared["original"])!=prepared["original"] or
                        self._entry(tp,operation_id,mount,stage_identity)!=stage_identity):
                        raise Rejected("replacement changed before commit")
                    self._check_root(fd,mount)
                    prepared["replacementPhase"]="ready"
                    self.db.execute("UPDATE operations SET prepared=?,state='pending' WHERE id=?",
                        (json.dumps(prepared,separators=(",",":")),operation_id))
                    try:
                        syscall_result(LIBC.renameat2(C.c_int(sp),C.c_char_p(os.fsencode(src[-1])),
                            C.c_int(tp),C.c_char_p(os.fsencode(operation_id)),C.c_uint(2)))
                    except OSError: pass
                    return self._settle(operation_id,prepared)
            except (OSError,Rejected,UnicodeError): return self._settle(operation_id,prepared)

    def execute(self, req, body=None):
        operation_id = req.get("operationId") if isinstance(req,dict) else None
        try:
            src,dst = validate(req)
            encoded = json.dumps(req,sort_keys=True,ensure_ascii=True,separators=(",",":"))
        except (Rejected,UnicodeError,TypeError):
            return self._response(operation_id,"rejected")
        with self._lock:
            prior = self._get(operation_id)
            if self._capture(operation_id):return self._response(operation_id,"rejected")
            if prior:
                if prior[0] != encoded:
                    return self._response(operation_id,"rejected")
                return self.inspect(operation_id)
            # Do not admit unrelated changes while any result is uncertain.
            if self.db.execute("SELECT 1 FROM operations WHERE state IN ('pending','ambiguous','staged') LIMIT 1").fetchone():
                return self._response(operation_id,"pending")
            kind = req["operation"]
            if kind=="replace":
                return self._response(operation_id,"rejected")
            if body is not None:
                return self._initial_finish(operation_id,encoded,"rejected")
            try:
                with self._verified() as (fd,mount), ExitStack() as stack:
                    sp_id, dp_id = req["expectedSourceParent"], req["expectedDestinationParent"]
                    value = req["expectedSource"]
                    if kind == "trash":
                        dst = (TRASH,operation_id)
                        dp_id = self.trash_id
                    if kind == "restore":
                        old = self._get(req["trashId"])
                        if (not old or old[1] != "done" or
                            not ((json.loads(old[0])["operation"] == "trash" and old[3] == value) or
                                 (json.loads(old[0])["operation"] == "replace" and json.loads(old[0])["expectedSource"] == value))):
                            raise Rejected("trash entry does not belong to journal")
                        src,sp_id = (TRASH,req["trashId"]),self.trash_id
                    dp = self._parent(stack,fd,mount,dst[:-1],dp_id)
                    if kind == "mkdir":
                        # Stage an empty directory in private trash first, so
                        # even a lost ACK after publication has an exact inode.
                        src,sp_id = (TRASH,".stage-"+operation_id),self.trash_id
                    sp = self._parent(stack,fd,mount,src[:-1],sp_id)
                    if kind == "mkdir":
                        if self._entry(dp,dst[-1],mount) is not None:
                            return self._initial_finish(operation_id,encoded,"conflict")
                        os.mkdir(src[-1],0o700,dir_fd=sp)
                        created=below(sp,(src[-1],),os.O_RDONLY | os.O_DIRECTORY)
                        try:
                            # Group read/traverse is the separate RO projection;
                            # the authority UID is the only writer.
                            os.fchown(created,-1,os.fstat(fd).st_gid)
                            os.fchmod(created,0o750)
                            os.fsync(created)
                        finally:
                            os.close(created)
                        os.fsync(sp)
                        value = self._entry(sp,src[-1],mount)
                    if not value or self._entry(sp,src[-1],mount,value) != value:
                        raise Rejected("source missing")
                    self._verify_tree(sp,src[-1],mount)
                    # Once durable, an interruption is reconciled, never retried.
                    prepared = dict(src=src,dst=dst,sp=sp_id,dp=dp_id,identity=value)
                    self._check_root(fd,mount)
                    self.db.execute("INSERT INTO operations VALUES(?,?, 'pending', ?, NULL)",
                                    (operation_id,encoded,json.dumps(prepared,separators=(",",":"))))
                    try:
                        syscall_result(LIBC.renameat2(C.c_int(sp),C.c_char_p(os.fsencode(src[-1])),
                            C.c_int(dp),C.c_char_p(os.fsencode(dst[-1])),C.c_uint(1)))
                    except OSError:
                        # EEXIST normally leaves both objects untouched. Every
                        # errno is nonetheless reconciled by exact identities.
                        pass
                    return self._settle(operation_id,prepared)
            except (OSError,Rejected,UnicodeError):
                if self._get(operation_id):
                    return self._finish(operation_id,"ambiguous")
                return self._initial_finish(operation_id,encoded,"rejected")
