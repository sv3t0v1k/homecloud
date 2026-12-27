"""Private, pinned mutual TLS protocol for the namespace authority.

No discovery, arbitrary URL, generic file transport, shell, or public-facing route.
Only an explicitly admitted bounded verified replacement stream is accepted.
The server is launched with a single enrolled source and client identity.
"""
from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import os
import re
import ssl
import stat
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from authority import (Authority, Rejected, below, statx, identity,
    user_path, valid_uuid, validate, MAX_REPLACEMENT_BYTES, REPLACEMENT_CHUNK_BYTES)

MAX_BODY = 64 * 1024
MAX_BATCH = 128
SHA = re.compile(r"[0-9a-f]{64}\Z")
ROUTES = {"/v1/execute", "/v1/bind", "/v1/seal", "/v1/replace", "/v1/replace-commit", "/v1/capture-begin", "/v1/capture-chunk", "/v1/capture-status", "/v1/capture-verify", "/v1/capture-cancel", "/v1/capture-commit"}

def local_catalogue(info, kind):
    items=[info.ino,info.btime.sec*1_000_000_000+info.btime.nsec]
    if kind=="file":
        if info.nlink!=1: raise Rejected("hard link")
        items.extend([info.ctime.sec*1_000_000_000+info.ctime.nsec,
                      info.mtime.sec*1_000_000_000+info.mtime.nsec,info.size])
    return ":".join(map(str,items))

def binding_node(value):
    if (not isinstance(value,dict) or set(value)!={"path","kind","catalogueIdentity"} or
        value["kind"] not in ("file","folder") or
        not isinstance(value["catalogueIdentity"],str) or
        not 0<len(value["catalogueIdentity"])<=240):
        raise Rejected("invalid binding request")
    if value["path"]==[] and value["kind"]=="folder":
        return (),value["kind"],value["catalogueIdentity"]
    return user_path(value["path"]),value["kind"],value["catalogueIdentity"]

class LocalBinding:
    def __init__(self,authority,source_identity):
        if not isinstance(source_identity,str) or not SHA.fullmatch(source_identity):
            raise Rejected("invalid enrolled source")
        self.authority=authority
        self.source_identity=source_identity
    def resolve(self,body):
        if (not isinstance(body,dict) or set(body)!={"sourceIdentity","nodes"} or
            body["sourceIdentity"]!=self.source_identity or not isinstance(body["nodes"],list) or
            not 1<=len(body["nodes"])<=MAX_BATCH):
            raise Rejected("invalid binding scope")
        nodes=[binding_node(n) for n in body["nodes"]]
        if len({n[0] for n in nodes})!=len(nodes):
            raise Rejected("duplicate binding")
        with self.authority._lock, self.authority._verified() as (root,mount):
            ids=[]
            for path,kind,catalogue in nodes:
                fd=below(root,path,os.O_PATH)
                try:
                    info=statx(fd)
                    self.authority._exclusive_object(info,mount)
                    if stat.S_ISDIR(info.mode)!=(kind=="folder"):
                        raise Rejected("object kind changed")
                    expected=self.source_identity if not path else local_catalogue(info,kind)
                    if expected!=catalogue:
                        raise Rejected("catalogue identity changed")
                    ids.append(identity(info))
                finally:
                    os.close(fd)
            self.authority._check_root(root,mount)
            return dict(sourceIdentity=self.source_identity,identities=ids)

def server_context(cert,key,ca):
    context=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version=ssl.TLSVersion.TLSv1_3
    context.verify_mode=ssl.CERT_REQUIRED
    context.load_cert_chain(os.fspath(cert),os.fspath(key))
    context.load_verify_locations(cafile=os.fspath(ca))
    return context

def json_unique(pairs):
    result={}
    for key,value in pairs:
        if key in result: raise ValueError("duplicate key")
        result[key]=value
    return result

class ManagementServer(ThreadingHTTPServer):
    # Capture allocation/readback run independently of unrelated namespace requests.
    # Bounded concurrent requests; process lock + short authority locks guard journal.
    daemon_threads=False
    # No public bind address, DNS resolution, or mutable request-time routing.
    allow_reuse_address=False
    def __init__(self,address,authority,binding,context,client_sha256):
        host,port=address
        ip=ipaddress.IPv4Address(host)
        if not (ip.is_loopback or
            any(ip in ipaddress.IPv4Network(block) for block in
                ("10.0.0.0/8","172.16.0.0/12","192.168.0.0/16"))):
            raise Rejected("private management address required")
        if not isinstance(client_sha256,str) or not SHA.fullmatch(client_sha256):
            raise Rejected("unverified client pin")
        if context.verify_mode!=ssl.CERT_REQUIRED or context.minimum_version<ssl.TLSVersion.TLSv1_3:
            raise Rejected("mutual TLS required")
        self.authority=authority
        self.binding=binding
        self.slots=threading.BoundedSemaphore(12)
        self.context=context
        self.client_sha256=client_sha256
        super().__init__(address,ManagementHandler)
    def get_request(self):
        raw,address=super().get_request()
        raw.settimeout(8)
        try:
            secured=self.context.wrap_socket(raw,server_side=True)
            return secured,address
        except BaseException:
            raw.close()
            raise
    def process_request(self,request,address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request);return
        try: super().process_request(request,address)
        except BaseException: self.slots.release();raise
    def process_request_thread(self,request,address):
        try: super().process_request_thread(request,address)
        finally: self.slots.release()
    def handle_error(self,request,client_address):
        # Never log payload, paths, certificate contents or exceptions from
        # storage requests. Operator diagnostics should use bounded states.
        return

class ManagementHandler(BaseHTTPRequestHandler):
    protocol_version="HTTP/1.0"
    server_version="HomeCloudAuthority"
    sys_version=""
    def log_message(self,*args): return
    def _reply(self,status,payload):
        encoded=json.dumps(payload,separators=(",",":"),ensure_ascii=True).encode()
        self.send_response(status)
        self.send_header("Content-Type","application/json")
        self.send_header("Cache-Control","no-store")
        self.send_header("Content-Length",str(len(encoded)))
        self.send_header("Connection","close")
        self.end_headers()
        self.wfile.write(encoded)
        self.close_connection=True
    def _authenticated(self):
        cert=self.connection.getpeercert(binary_form=True)
        if cert and hmac.compare_digest(hashlib.sha256(cert).hexdigest(),
                                         self.server.client_sha256):
            return True
        self._reply(403,{"error":"forbidden"})
        return False
    def _read_json(self):
        lengths=self.headers.get_all("Content-Length",[])
        types=self.headers.get_all("Content-Type",[])
        if (self.headers.get("Transfer-Encoding") is not None or len(lengths)!=1 or
            not re.fullmatch(r"[1-9][0-9]{0,8}",lengths[0]) or len(types)!=1 or
            types[0].lower()!="application/json"):
            self._reply(400,{"error":"invalid request"})
            return None
        size=int(lengths[0])
        if size>MAX_BODY:
            self._reply(413,{"error":"request too large"})
            return None
        data=self.rfile.read(size)
        if len(data)!=size:
            self._reply(400,{"error":"incomplete request"})
            return None
        try:
            body=json.loads(data.decode("utf-8"),object_pairs_hook=json_unique,
                parse_constant=lambda value: (_ for _ in ()).throw(ValueError()))
            if not isinstance(body,dict): raise ValueError()
            return body
        except (ValueError,UnicodeError,RecursionError):
            self._reply(400,{"error":"invalid JSON"})
            return None
    def _read_replacement(self,chunk=False):
        lengths=self.headers.get_all("Content-Length",[])
        types=self.headers.get_all("Content-Type",[])
        if (self.headers.get("Transfer-Encoding") is not None or len(lengths)!=1 or
            not re.fullmatch(r"[1-9][0-9]{0,9}",lengths[0]) or len(types)!=1 or
            types[0].lower()!="application/octet-stream"):
            self._reply(400,{"error":"invalid request"}); return None
        length=int(lengths[0])
        if length>4+MAX_BODY+(REPLACEMENT_CHUNK_BYTES if chunk else MAX_REPLACEMENT_BYTES):
            self._reply(413,{"error":"request too large"}); return None
        try:
            prefix=self.rfile.read(4)
            if len(prefix)!=4: raise ValueError()
            size=int.from_bytes(prefix,"big")
            if not 1<=size<=MAX_BODY or 4+size>length: raise ValueError()
            data=self.rfile.read(size)
            if len(data)!=size: raise ValueError()
            body=json.loads(data.decode("utf-8"),object_pairs_hook=json_unique,
                parse_constant=lambda value: (_ for _ in ()).throw(ValueError()))
            if chunk:
                if set(body)!={"operationId","offset","bytes","sha256"} or not valid_uuid(body["operationId"]) or type(body["offset"]) is not int or not 0<=body["offset"]<=2**53-1 or type(body["bytes"]) is not int or not 1<=body["bytes"]<=REPLACEMENT_CHUNK_BYTES or not isinstance(body["sha256"],str) or not SHA.fullmatch(body["sha256"]) or 4+size+body["bytes"]!=length:
                    raise ValueError()
            else:
                validate(body)
                if body["operation"]!="replace" or 4+size+body["contentBytes"]!=length: raise ValueError()
            return body
        except (ValueError,Rejected,UnicodeError,RecursionError):
            self._reply(400,{"error":"invalid replacement frame"}); return None
    def do_POST(self):
        if not self._authenticated(): return
        if self.path not in ROUTES:
            self._reply(404,{"error":"not found"})
            return
        body=self._read_replacement(self.path=="/v1/capture-chunk") if self.path in ("/v1/replace","/v1/capture-chunk") else self._read_json()
        if body is None: return
        try:
            if self.path.startswith("/v1/capture-"):
                verify=getattr(self.server.binding,"verify_source",None)
                if verify is not None: verify()
                action=self.path[len("/v1/capture-"):]
                a=self.server.authority
                if action=="begin": result=a.begin_replacement(body)
                elif action=="chunk":
                    data=self.rfile.read(body["bytes"])
                    result=a.append_replacement(body["operationId"],body["offset"],body["sha256"],data)
                elif action=="commit":
                    if set(body)!={"request","stageIdentity"}: self._reply(400,{"error":"invalid commit"});return
                    result=a.commit_resumable_replacement(body["request"],body["stageIdentity"])
                elif set(body)!={"operationId"} or not valid_uuid(body["operationId"]):
                    self._reply(400,{"error":"invalid capture"});return
                else:
                    method={"status":a.replacement_status,"verify":a.start_verify_replacement,"cancel":a.cancel_replacement}[action]
                    result=method(body["operationId"])
            elif self.path=="/v1/replace":
                verify=getattr(self.server.binding,"verify_source",None)
                if verify is not None: verify()
                result=self.server.authority.stage_replacement(body,self.rfile)
            elif self.path=="/v1/replace-commit":
                if set(body)!={"request","stageIdentity"}:
                    self._reply(400,{"error":"invalid commit"}); return
                verify=getattr(self.server.binding,"verify_source",None)
                if verify is not None: verify()
                result=self.server.authority.commit_replacement(body["request"],body["stageIdentity"])
            elif self.path=="/v1/execute":
                if body.get("operation")=="replace":
                    self._reply(400,{"error":"replacement stream required"}); return
                verify=getattr(self.server.binding,"verify_source",None)
                if verify is not None: verify()
                result=self.server.authority.execute(body)
            elif self.path=="/v1/seal":
                result=self.server.authority.seal(body)
            else:
                result=self.server.binding.resolve(body)
            self._reply(200,result)
        except (Rejected,OSError,UnicodeError):
            self._reply(409,{"error":"source changed or unavailable"})
    def do_GET(self):
        if not self._authenticated(): return
        if self.path=="/v1/capabilities":
            if self.headers.get("Content-Length") or self.headers.get("Transfer-Encoding"):
                self._reply(400,{"error":"unexpected body"}); return
            self._reply(200,{"sourceIdentity":self.server.binding.source_identity,"replacement":"resumable-atomic-exchange-v3"}); return
        prefix="/v1/operations/"
        if not self.path.startswith(prefix) or not valid_uuid(self.path[len(prefix):]):
            self._reply(404,{"error":"not found"})
            return
        if self.headers.get("Content-Length") or self.headers.get("Transfer-Encoding"):
            self._reply(400,{"error":"unexpected body"})
            return
        self._reply(200,self.server.authority.inspect(self.path[len(prefix):]))
