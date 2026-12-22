#!/usr/bin/env python3
"""Real Python/Node loopback tests; no GitHub, signing, production data or standalone Chrome."""
import hashlib, http.server, importlib.util, json, os, shutil, socket, ssl, subprocess, tempfile, threading, unittest
from pathlib import Path
ROOT=Path(__file__).resolve().parent
def mod(name,file):
    spec=importlib.util.spec_from_file_location(name,ROOT/file)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
guest=mod("relay_guest","guest.py")
outer=mod("relay_outer","signed-guest-host.py")
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self,*_):pass
    def do_GET(self):
        self.send_response(200);self.send_header("Content-Type","text/plain");self.end_headers();self.wfile.write(b"private fixture")

class Transport(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp=tempfile.TemporaryDirectory(prefix="hc-local-tls-regression-")
        cls.dir=Path(cls.tmp.name)
        cls.pem=cls.dir/"cert.pem";key=cls.dir/"key"
        subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-sha256","-nodes","-days","1",
                       "-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1",
                       "-keyout",str(key),"-out",str(cls.pem)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True,timeout=10)
        cls.ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);cls.ctx.load_cert_chain(str(cls.pem),str(key))
    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()
    def server(self,deadline):
        s=guest.ProbeHTTPServer(self.ctx,Handler,deadline=deadline)
        t=threading.Thread(target=s.serve_forever,daemon=True);t.start()
        self.addCleanup(t.join,3);self.addCleanup(s.server_close);self.addCleanup(s.shutdown)
        return s
    def strict_get(self,server,ctx,timeout=0.8):
        import http.client
        c=http.client.HTTPSConnection("127.0.0.1",server.server_port,context=ctx,timeout=timeout)
        try:
            c.request("GET","/")
            response=c.getresponse()
            return response.status,response.read()
        finally:c.close()
    def test_idle_client_does_not_block_known_pem(self):
        s=self.server(2)
        idle=socket.create_connection(("127.0.0.1",s.server_port),timeout=1)
        self.addCleanup(idle.close)
        self.assertEqual(self.strict_get(s,ssl.create_default_context(cafile=str(self.pem))),(200,b"private fixture"))
    def test_incomplete_handshake_has_deadline(self):
        s=self.server(0.25)
        idle=socket.create_connection(("127.0.0.1",s.server_port),timeout=1)
        self.addCleanup(idle.close)
        self.assertEqual(idle.recv(1),b"")
    def test_unknown_pem_still_refused(self):
        s=self.server(2)
        with self.assertRaises(ssl.SSLCertVerificationError):self.strict_get(s,ssl.create_default_context())

PROBE_MOCK=r"""
const target=process.argv[1];const k=process.env.SYNTH_CASE;
exports.chromium={launch:async o=>{
  if(!o.chromiumSandbox||o.ignoreHTTPSErrors)throw Error('policy regression');
  return {close: async()=>{},
    newPage: async opts=>{
     if(opts?.serviceWorkers!=='block')throw Error('policy regression');
     let cb, failed;
     const fire=async (url,nav)=>{
       let aborted=false;
       await cb({request:()=>({url:()=>url,method:()=> 'GET',isNavigationRequest:()=>nav,redirectedFrom:()=>null}),
          fulfill:async o=>{
            if (o.response && k==='fulfill')throw Error('LOCAL_SECRET');
            if (o.response && k==='goto-await-settle')await new Promise(r=>setTimeout(r,25)); },
          continue:async()=>{},
          abort:async()=>{aborted=true;},
          fetch:async o=>{
            if(o.maxRedirects!==0||o.ignoreHTTPSErrors)throw Error('policy regression');
            if(k==='fetch-tls')throw Error('self-signed certificate LOCAL_SECRET');
            if(k==='fetch')throw Error('LOCAL_SECRET');
            if(k==='fetch-timeout')throw Error('Timed out LOCAL_SECRET');
            return {status:()=>k==='redirect'?302:200,url:()=>url};
          }});
       return aborted;
     };
     return {route:async(_glob,f)=>{cb=f;},on:(_k,h)=>{failed=h;},
       close:async()=>{},
       goto: async url=>{
         if(url===target&&k==='goto-before')throw Error('LOCAL_SECRET');
         const fireResult=fire(url,true);
         const abort=url===target&&k==='goto-await-settle'?false:await fireResult;
         if(abort||(url===target&&k==='goto-after'))throw Error('LOCAL_SECRET');
         return {status:()=>200,url:()=>url,text:async()=>k==='relay-body'?'odd':'private fixture'};
       },
       evaluate:async (_f,url)=>{
         if(k==='native-tls'){failed?.({url:()=>url,failure:()=>({errorText:'net::ERR_CERT_AUTHORITY_INVALID'})});return {failed:true};}
         if(k==='native-timeout')return {failed:true,timeout:true};
         if(k==='native-status')return {status:302,body:'private fixture',url};
         if(k==='native-body')return {status:200,body:'odd',url};
         return {status:200,body:'private fixture',url};
       }};
    }};
}};
"""

class Codes(unittest.TestCase):
    def test_fixed_error_protocol(self):
        for rc,phase,kind in ((40,"NATIVE_HTTPS","TLS_REJECTED"),(41,"NATIVE_HTTPS","COMMAND_FAILED"),
            (43,"NATIVE_RESPONSE","RESPONSE_MISMATCH"),(44,"ROUTE_FETCH","TLS_REJECTED"),
            (46,"ROUTE_FETCH","TIMEOUT"),(47,"ROUTE_FETCH","RESPONSE_MISMATCH"),
            (48,"ROUTE_FULFILL","COMMAND_FAILED"),(49,"RELAY_GOTO_BEFORE_ROUTE","COMMAND_FAILED"),
            (50,"RELAY_GOTO_AFTER_FULFILL","COMMAND_FAILED"),(53,"RELAY_RESPONSE","RESPONSE_MISMATCH")):
            with self.subTest(rc=rc):
                with self.assertRaises(guest.BrowserFailure) as fail:
                    with guest.browser_phase("CHROMIUM_PROBE"):
                        raise subprocess.CalledProcessError(rc,["private command"],stderr=b"secret")
                x=guest.browser_event(fail.exception)
                self.assertEqual(x,{"stage":"BROWSER_SETUP","browserPhase":phase,"kind":kind})
                with self.assertRaisesRegex(ValueError,phase+": "+kind):
                    outer.accepted({"phase":"STOP",**x},"guest-preflight",[],None)
        self.assertIn("redirect:'error'",guest.BROWSER_PROBE)
        self.assertIn("chromiumSandbox:true",guest.BROWSER_PROBE)
        self.assertNotIn("ignoreHTTPSErrors",guest.BROWSER_PROBE)
    @unittest.skipUnless(shutil.which("node"),"Node required for fixed protocol smoke")
    def test_real_node_handles_each_mocked_boundary_without_logging(self):
        with tempfile.TemporaryDirectory(prefix="hc-local-probe-code-") as tmp:
            f=Path(tmp)/"synthetic.cjs";f.write_text(PROBE_MOCK)
            urls=("https://127.0.0.1:8443/","https://example.test/","https://127.0.0.1:8443/?x=1")
            cases=(("pass",0),("goto-await-settle",0),("native-tls",40),("native-timeout",42),("native-status",43),
                ("native-body",43),("fetch-tls",44),("fetch",45),("fetch-timeout",46),("redirect",47),
                ("fulfill",48),("goto-before",49),("goto-after",50),("relay-body",53))
            for variant,code in cases:
                with self.subTest(variant=variant):
                    self.check(f,urls[0],variant,code)
            for url in urls[1:]:self.check(f,url,"pass",54)
    def check(self,f,url,variant,expected):
        e={"PATH":os.environ["PATH"],"HOMECLOUD_PLAYWRIGHT_MODULE":str(f),"SYNTH_CASE":variant,"HOMECLOUD_CHROMIUM_BIN":"/expected/browser"}
        run=subprocess.run(["node","-e",guest.BROWSER_PROBE,url],env=e,capture_output=True,timeout=4)
        self.assertEqual((run.returncode,run.stdout,run.stderr),(expected,b"",b""))

if __name__=="__main__":unittest.main(verbosity=2)
