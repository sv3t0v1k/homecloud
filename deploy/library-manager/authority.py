"""Single-writer Linux namespace authority. No generic filesystem or shell API.

Run only for a host-enrolled, exclusively managed ext4/XFS directory.
The coordinator authenticates and authorizes each exact request. It cannot
configure the root or journal via the wire. This module is not a network server.
"""
from __future__ import annotations

import ctypes as C
import errno
import fcntl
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
STATX_MASK = 0x1FFF  # basic + birth time + mount id
LIBC = C.CDLL(None, use_errno=True)
LIBC.syscall.restype = C.c_long
ID_PATTERN = re.compile(r"native-v1:[0-9]+:[0-9]+:[0-9]+:[0-9]+\Z")
DECIMAL = re.compile(r"(?:0|[1-9][0-9]{0,18})\Z")
FIELDS = frozenset(("operationId", "operation", "source", "destination",
    "expectedSource", "expectedSourceParent", "expectedDestinationParent",
    "generation", "revision", "trashId"))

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

def validate(req):
    if not isinstance(req, dict) or set(req) != FIELDS:
        raise Rejected("invalid request")
    if not valid_uuid(req["operationId"]) or not valid_uuid(req["generation"]):
        raise Rejected("invalid operation identity")
    if not isinstance(req["revision"], str) or not DECIMAL.fullmatch(req["revision"]):
        raise Rejected("invalid revision")
    kind = req["operation"]
    if kind not in ("mkdir","move","trash","restore"):
        raise Rejected("unknown operation")
    if kind in ("move","trash"):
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
    if src is not None and dst is not None and dst[:len(src)] == src:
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

    def _settle(self, operation_id, prepared):
        """Reconcile by exact identities only. Never replay a mutation."""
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
            validate(req)
            encoded=json.dumps(req,sort_keys=True,ensure_ascii=True,separators=(",",":"))
        except (Rejected,UnicodeError,TypeError):
            return self._response(operation_id,"ambiguous")
        with self._lock:
            prior=self._get(operation_id)
            if prior:
                if prior[0]!=encoded:
                    return self._response(operation_id,"ambiguous")
                return self.inspect(operation_id)
            return self._initial_finish(operation_id,encoded,"rejected")

    def execute(self, req):
        operation_id = req.get("operationId") if isinstance(req,dict) else None
        try:
            src,dst = validate(req)
            encoded = json.dumps(req,sort_keys=True,ensure_ascii=True,separators=(",",":"))
        except (Rejected,UnicodeError,TypeError):
            return self._response(operation_id,"rejected")
        with self._lock:
            prior = self._get(operation_id)
            if prior:
                if prior[0] != encoded:
                    return self._response(operation_id,"rejected")
                return self.inspect(operation_id)
            # Do not admit unrelated changes while any result is uncertain.
            if self.db.execute("SELECT 1 FROM operations WHERE state IN ('pending','ambiguous') LIMIT 1").fetchone():
                return self._response(operation_id,"pending")
            kind = req["operation"]
            try:
                with self._verified() as (fd,mount), ExitStack() as stack:
                    sp_id, dp_id = req["expectedSourceParent"], req["expectedDestinationParent"]
                    value = req["expectedSource"]
                    if kind == "trash":
                        dst = (TRASH,operation_id)
                        dp_id = self.trash_id
                    if kind == "restore":
                        old = self._get(req["trashId"])
                        if (not old or old[1] != "done" or old[3] != value or
                            json.loads(old[0])["operation"] != "trash"):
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
