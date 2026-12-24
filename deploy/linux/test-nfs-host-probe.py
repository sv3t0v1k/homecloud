#!/usr/bin/env python3
"""Bounded host subprocess contract without NFS or privileged operations."""
import importlib.util
import io
import json
import os
import stat
import subprocess
import tempfile
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('preflight',Path(__file__).with_name('preflight.py'))
p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
SOURCE={'version':2,'kind':'nfs4-readonly','key':'nas','server':'10.77.0.1','exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys','rootHandleSha256':'a'*64,'markerSha256':'b'*64}
WRAPPER=Path('/mnt/homecloud-external/nas');MOUNT={'mountId':'42','devMajor':'0','devMinor':'54'}

class HostProbeTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.lock=Path(self.temp.name)/'external-nfs-probe.lock';self.lock.write_bytes(b'homecloud-nfs-probe-v1\n');self.lock.chmod(0o600)
        original=os.fstat
        def root_stat(fd):
            info=original(fd)
            return SimpleNamespace(st_mode=stat.S_IFREG|0o600,st_uid=0,st_gid=0,st_nlink=1,st_size=info.st_size,st_dev=info.st_dev,st_ino=info.st_ino)
        def open_local(path,*,profile=False):return os.open(path,os.O_RDONLY|os.O_CLOEXEC)
        for patcher in (patch.object(p,'_ext_open',side_effect=open_local),patch.object(p.os,'fstat',side_effect=root_stat)):
            patcher.start();self.addCleanup(patcher.stop)

    def test_only_capless_fixed_child_and_local_wrapper_outside_enrollment(self):
        class Success:
            returncode=0;stdout=io.BytesIO()
            def communicate(self,timeout): self_timeout=timeout;assert self_timeout==3.0;return b'NFS_PROBE_OK\n',None
        with patch.object(p.subprocess,'Popen',return_value=Success()) as launch:
            p._ext_nfs_probe(WRAPPER,SOURCE,self.lock)
            args,kwargs=launch.call_args
            self.assertEqual(args[0][:5],['/usr/bin/python3','-I','-S','-B','-c'])
            request=json.loads(args[0][-1]);self.assertEqual(request['wrapper'],str(WRAPPER));self.assertIsNone(request['physicalMount'])
            self.assertEqual((kwargs['user'],kwargs['group'],kwargs['extra_groups']),(1001,65533,()))
            self.assertEqual(kwargs['env'],{'PATH':'/usr/bin:/bin','LANG':'C','LC_ALL':'C'})
            self.assertEqual(len(kwargs['pass_fds']),1)
            p._ext_nfs_probe(WRAPPER,SOURCE,self.lock,physical_mount=MOUNT)
            self.assertEqual(json.loads(launch.call_args.args[0][-1])['physicalMount'],MOUNT)

    def test_observation_requires_explicit_zero_placeholder_and_physical_mount(self):
        class Observation:
            returncode=0;stdout=io.BytesIO()
            def communicate(self,timeout):return b'NFS_OBSERVATION '+b'f'*64+b'\n',None
        source={**SOURCE,'rootHandleSha256':'0'*64}
        with patch.object(p.subprocess,'Popen',return_value=Observation()) as launch:
            for candidate,mount in ((SOURCE,MOUNT),(source,None)):
                with self.assertRaises(ValueError):p._ext_nfs_probe(WRAPPER,candidate,self.lock,physical_mount=mount,observe=True)
            launch.assert_not_called()
            self.assertEqual(p._ext_nfs_probe(WRAPPER,source,self.lock,physical_mount=MOUNT,observe=True),'f'*64)
            self.assertTrue(json.loads(launch.call_args.args[0][-1])['observe'])
            with self.assertRaises(ValueError):p._ext_nfs_probe(WRAPPER,source,self.lock,physical_mount=MOUNT)

    def test_deadline_does_not_wait_and_stuck_child_retains_interprocess_lock(self):
        held=[];killed=[]
        class Stuck:
            returncode=None;stdout=io.BytesIO()
            def communicate(self,timeout):raise subprocess.TimeoutExpired('fixture',timeout)
            def kill(self):killed.append(True)
            def wait(self,*args,**kwargs):raise AssertionError('must never wait for hard NFS after deadline')
        def launch(_argv,**kwargs):held.append(os.dup(kwargs['pass_fds'][0]));return Stuck()
        try:
            with patch.object(p.subprocess,'Popen',side_effect=launch) as child:
                with self.assertRaisesRegex(ValueError,'deadline'):p._ext_nfs_probe(WRAPPER,SOURCE,self.lock,physical_mount=MOUNT)
                self.assertEqual(killed,[True]);self.assertEqual(child.call_count,1)
                with self.assertRaisesRegex(ValueError,'busy'):p._ext_nfs_probe(WRAPPER,SOURCE,self.lock)
                self.assertEqual(child.call_count,1)
        finally:
            for fd in held:os.close(fd)
        class Success:
            returncode=0;stdout=io.BytesIO()
            def communicate(self,timeout):return b'NFS_PROBE_OK\n',None
        with patch.object(p.subprocess,'Popen',return_value=Success()):p._ext_nfs_probe(WRAPPER,SOURCE,self.lock)

    def test_invalid_reply_and_untrusted_lock_refused(self):
        class Bad:
            returncode=0;stdout=io.BytesIO()
            def communicate(self,timeout):return b'not the fixed reply',None
        with patch.object(p.subprocess,'Popen',return_value=Bad()):
            with self.assertRaisesRegex(ValueError,'probe refused'):p._ext_nfs_probe(WRAPPER,SOURCE,self.lock)
        self.lock.write_bytes(b'unapproved')
        with patch.object(p.subprocess,'Popen') as launch:
            with self.assertRaisesRegex(ValueError,'probe lock'):p._ext_nfs_probe(WRAPPER,SOURCE,self.lock)
            launch.assert_not_called()

class HostChildPathProofTests(unittest.TestCase):
    def child_namespace(self):
        code=p._EXT_NFS_PROBE_PROGRAM.rsplit('try:main()',1)[0]
        namespace={'__name__':'synthetic-host-child'};exec(compile(code,'<signed-host-program>','exec'),namespace)
        return namespace
    def test_marker_swap_after_pinned_read_is_not_enrollment_proof(self):
        import hashlib
        ns=self.child_namespace();data=b'source-marker';source={**SOURCE,'markerSha256':hashlib.sha256(data).hexdigest()}
        root=('a'*64,4096,16877,2,1,0,2,0);marker=('b'*64,len(data),33188,1,1,0,2,0);replacement=('c'*64,len(data),33188,1,1,0,2,0)
        switched=[False]
        def safe(parent,key,flags,resolve):return 100 if key=='export' else (104 if switched[0] else 101)
        ns['safe_open']=safe;ns['snapshot']=lambda fd,kind,expected:{100:root,101:marker,104:replacement}[fd]
        ns['fs_type']=lambda fd:0x9fa0
        original=ns['os']
        def read(fd,length,offset):switched[0]=True;return data
        ns['os']=SimpleNamespace(**{name:getattr(original,name,0x200000) for name in ('O_RDONLY','O_DIRECTORY','O_CLOEXEC','O_PATH','O_NONBLOCK')},open=lambda path,flags,**kwargs:10 if isinstance(path,str) and path.startswith('/') else int(path),close=lambda fd:None,pread=read)
        with self.assertRaises(ValueError):ns['physical_probe'](50,source,MOUNT)

    def test_reopen_visible_absolute_wrapper_after_physical_enrollment(self):
        import sys
        ns=self.child_namespace();ns['check_privilege']=lambda:None
        opens=[]
        ns['wrapper_fd']=lambda path: (opens.append(path),50 if len(opens)==1 else 51)[1]
        ns['wrapper_signature']=lambda fd: (1,fd,0o40755,'19')
        ns['physical_probe']=lambda wrapper,source,expected: ('proof',)
        ns['os']=SimpleNamespace(close=lambda fd:None)
        request={'wrapper':str(WRAPPER),'source':SOURCE,'physicalMount':MOUNT}
        with patch.object(sys,'argv',['child',json.dumps(request)]),patch.object(sys,'stdout',io.StringIO()):
            with self.assertRaises(ValueError):ns['main']()


if __name__=='__main__':unittest.main()
