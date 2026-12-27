"""mTLS integration using ephemeral fixture certificates and a disposable ext4 volume."""
import hashlib
import http.client
import json
import pathlib
import ssl
import subprocess
import tempfile
import threading
import time
import unittest

from authority import Authority, TRASH, identity_at
from server import ManagementServer, LocalBinding, server_context
from test_authority import op

class TransportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp=tempfile.TemporaryDirectory()
        cls.base=pathlib.Path(cls.temp.name)
        cwd=cls.base
        def openssl(*args):
            subprocess.run(['openssl',*args],cwd=cwd,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        openssl('req','-x509','-newkey','rsa:2048','-nodes','-keyout','ca.key','-out','ca.pem','-days','1','-subj','/CN=fixture authority')
        for name in ('server','good','other'):
            openssl('req','-newkey','rsa:2048','-nodes','-keyout',name+'.key','-out',name+'.csr','-subj',f'/CN={name}')
            ext=cwd/(name+'.ext')
            ext.write_text('subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' if name=='server' else 'extendedKeyUsage=clientAuth\n')
            openssl('x509','-req','-in',name+'.csr','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial','-out',name+'.pem','-days','1','-extfile',name+'.ext')
    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()
    def setUp(self):
        self.fixture=tempfile.TemporaryDirectory(dir=self.base)
        root=pathlib.Path(self.fixture.name)/'root'
        journal=pathlib.Path(self.fixture.name)/'journal'
        root.mkdir(mode=0o700); (root/TRASH).mkdir(mode=0o700); journal.mkdir(mode=0o700)
        self.root=root
        self.rootid=identity_at(root)
        self.a=Authority(root,journal,self.rootid,identity_at(root/TRASH))
        b=self.base
        pin=hashlib.sha256(ssl.PEM_cert_to_DER_cert((b/'good.pem').read_text())).hexdigest()
        self.source='a'*64
        self.s=ManagementServer(('127.0.0.1',0),self.a,LocalBinding(self.a,self.source),
            server_context(b/'server.pem',b/'server.key',b/'ca.pem'),pin)
        self.thread=threading.Thread(target=self.s.serve_forever,daemon=True)
        self.thread.start()
    def tearDown(self):
        self.s.shutdown(); self.s.server_close(); self.thread.join(3)
        self.a.close(); self.fixture.cleanup()
    def conn(self,certificate='good'):
        ctx=ssl.create_default_context(cafile=str(self.base/'ca.pem'))
        if certificate:
            ctx.load_cert_chain(str(self.base/(certificate+'.pem')),str(self.base/(certificate+'.key')))
        return http.client.HTTPSConnection('127.0.0.1',self.s.server_address[1],context=ctx,timeout=5)
    def call(self,method,path,body=None,certificate='good'):
        conn=self.conn(certificate)
        try:
            conn.request(method,path,body=json.dumps(body) if body is not None else None,
                         headers={'Content-Type':'application/json'})
            response=conn.getresponse(); payload=response.read(65536)
            return response.status,json.loads(payload)
        finally: conn.close()
    def replacement(self, data=b'new'):
        (self.root/'target').write_bytes(b'old')
        return op('replace',source=['target'],destination=['target'],
            expectedSource=identity_at(self.root/'target'),expectedSourceParent=self.rootid,
            expectedDestinationParent=self.rootid,contentBytes=len(data),
            contentSha256=hashlib.sha256(data).hexdigest())
    def stream(self, req, data, certificate='good'):
        metadata=json.dumps(req).encode(); frame=len(metadata).to_bytes(4,'big')+metadata+data
        conn=self.conn(certificate)
        try:
            conn.request('POST','/v1/replace',body=frame,headers={'Content-Type':'application/octet-stream'})
            response=conn.getresponse(); return response.status,json.loads(response.read(65536))
        finally: conn.close()
    def test_resumable_tls_chunks_and_commit(self):
        first=b'a'*(8*1024**2);req=self.replacement(first+b'def');operation=req['operationId']
        self.assertEqual(self.call('GET','/v1/capabilities')[1]['replacement'],'resumable-atomic-exchange-v3')
        self.assertEqual(self.call('POST','/v1/capture-begin',req)[1]['state'],'receiving')
        def chunk(offset,data,digest=None):
            meta=json.dumps(dict(operationId=operation,offset=offset,bytes=len(data),sha256=digest or hashlib.sha256(data).hexdigest())).encode()
            conn=self.conn()
            try:
                conn.request('POST','/v1/capture-chunk',body=len(meta).to_bytes(4,'big')+meta+data,headers={'Content-Type':'application/octet-stream'})
                response=conn.getresponse();return response.status,json.loads(response.read(65536))
            finally:conn.close()
        self.assertEqual(chunk(0,first,'0'*64)[1]['state'],'rejected')
        self.assertEqual(chunk(0,first)[1]['offset'],len(first))
        self.assertEqual(chunk(0,first)[1]['offset'],len(first))
        self.assertEqual(self.call('POST','/v1/capture-status',dict(operationId=operation))[1]['offset'],len(first))
        self.assertEqual(chunk(len(first),b'def')[1]['offset'],len(first)+3)
        stage=self.call('POST','/v1/capture-verify',dict(operationId=operation))[1]
        self.assertEqual(stage['state'],'verifying')
        for _ in range(100):
            stage=self.call('POST','/v1/capture-status',dict(operationId=operation))[1]
            if stage['state']!='verifying':break
            time.sleep(.02)
        self.assertEqual(stage['state'],'captured')
        self.assertEqual((self.root/'target').read_bytes(),b'old')
        committed=self.call('POST','/v1/capture-commit',dict(request=req,stageIdentity=stage['identity']))[1]
        self.assertEqual(committed['state'],'done')
        self.assertEqual(self.call('POST','/v1/capture-commit',dict(request=req,stageIdentity=stage['identity']))[1],committed)
        self.assertEqual(self.call('POST','/v1/capture-cancel',dict(operationId=operation))[1]['state'],'finished')
        self.assertEqual((self.root/'target').read_bytes(),first+b'def')
        self.assertEqual((self.root/TRASH/operation).read_bytes(),b'old')
    def test_replacement_stream_only_pinned_client_and_preserves_old(self):
        req=self.replacement()
        try: self.assertEqual(self.stream(req,b'new','other')[0],403)
        except (ssl.SSLError,ConnectionError): pass
        self.assertEqual((self.root/'target').read_bytes(),b'old')
        status,stage=self.stream(req,b'new')
        self.assertEqual(status,200); self.assertEqual(stage['state'],'staged')
        self.assertEqual((self.root/'target').read_bytes(),b'old')
        status,receipt=self.call('POST','/v1/replace-commit',dict(request=req,stageIdentity=stage['identity']))
        self.assertEqual(status,200);self.assertEqual(receipt['state'],'done')
        self.assertEqual((self.root/'target').read_bytes(),b'new')
        self.assertEqual((self.root/TRASH/req['operationId']).read_bytes(),b'old')
    def test_replacement_frame_rejects_length_mismatch(self):
        req=self.replacement()
        self.assertEqual(self.stream(req,b'new-extra')[0],400)
        self.assertEqual((self.root/'target').read_bytes(),b'old')
    def test_replacement_json_execute_cannot_commit(self):
        req=self.replacement()
        self.assertEqual(self.call('POST','/v1/execute',req)[0],400)
        self.assertEqual((self.root/'target').read_bytes(),b'old')
    def test_pinned_peer_and_operation_receipt(self):
        req=op('mkdir', destination=['test'],expectedDestinationParent=self.rootid)
        status,result=self.call('POST','/v1/execute',req)
        self.assertEqual(status,200)
        self.assertEqual(result['state'],'done')
        self.assertEqual(self.call('GET','/v1/operations/'+req['operationId']),(200,result))
    def test_seal_over_tls_blocks_late_request(self):
        req=op('mkdir',destination=['late'],expectedDestinationParent=self.rootid)
        self.assertEqual(self.call('POST','/v1/seal',req)[1]['state'],'rejected')
        self.assertEqual(self.call('POST','/v1/execute',req)[1]['state'],'rejected')
        self.assertFalse((self.root/'late').exists())
    def test_another_ca_valid_peer_cannot_mutate(self):
        req=op('mkdir',destination=['test'],expectedDestinationParent=self.rootid)
        try:
            status,_=self.call('POST','/v1/execute',req,'other')
            self.assertEqual(status,403)
        except (ssl.SSLError,ConnectionError): pass
        self.assertFalse((self.root/'test').exists())
    def test_no_client_cert_cannot_mutate(self):
        req=op('mkdir',destination=['test'],expectedDestinationParent=self.rootid)
        with self.assertRaises((ssl.SSLError,ConnectionError)):
            self.call('POST','/v1/execute',req,None)
        self.assertFalse((self.root/'test').exists())
    def test_bind_refuses_wrong_source_identity(self):
        status,_=self.call('POST','/v1/bind',{'sourceIdentity':'b'*64,'nodes':[
            {'path':[],'kind':'folder','catalogueIdentity':self.source}]})
        self.assertEqual(status,409)
    def test_exact_local_binding(self):
        status,result=self.call('POST','/v1/bind',{'sourceIdentity':self.source,'nodes':[
            {'path':[],'kind':'folder','catalogueIdentity':self.source}]})
        self.assertEqual(status,200)
        self.assertEqual(result,{'sourceIdentity':self.source,'identities':[self.rootid]})
        status,_=self.call('POST','/v1/bind',{'sourceIdentity':self.source,'nodes':[
            {'path':[],'kind':'folder','catalogueIdentity':'c'*64}]})
        self.assertEqual(status,409)
    def test_unknown_method_route_and_unbounded_payload_denied(self):
        self.assertEqual(self.call('POST','/v1/shell',{})[0],404)
        self.assertEqual(self.call('POST','/v1/execute',{'data':'x'*70000})[0],413)

if __name__=='__main__': unittest.main(verbosity=2)
