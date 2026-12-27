"""mTLS integration using ephemeral fixture certificates and a disposable ext4 volume."""
import hashlib
import http.client
import json
import pathlib
import ssl
import subprocess
import tempfile
import threading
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
