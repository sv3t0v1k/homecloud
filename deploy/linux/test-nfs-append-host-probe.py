#!/usr/bin/env python3
"""Bounded signed v3 host subprocess contract. No NFS mount on test runner."""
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
SOURCE={'version':3,'kind':'nfs4-appendonly','key':'nas','server':'10.77.0.1','exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys',
        'rootHandleSha256':'1'*64,'markerHandleSha256':'2'*64,'markerSha256':'3'*64,'stagingHandleSha256':'4'*64,
        'uploadDirectory':'Входящие','uploadHandleSha256':'5'*64}
PAIR={'writer':{'mountId':'42','devMajor':'0','devMinor':'54'},'reader':{'mountId':'43','devMajor':'0','devMinor':'54'}}

class AppendProbeTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.lock=Path(self.temp.name)/'external-nfs-probe.lock';self.lock.write_bytes(b'homecloud-nfs-probe-v1\n');self.lock.chmod(0o600)
        original=os.fstat
        def root_stat(fd):
            info=original(fd)
            return SimpleNamespace(st_mode=stat.S_IFREG|0o600,st_uid=0,st_gid=0,st_nlink=1,st_size=info.st_size,st_dev=info.st_dev,st_ino=info.st_ino)
        for obj,name,side in ((p,'_ext_open',lambda path,**kw:os.open(path,os.O_RDONLY|os.O_CLOEXEC)),(p.os,'fstat',root_stat)):
            q=patch.object(obj,name,side_effect=side);q.start();self.addCleanup(q.stop)

    def test_only_fixed_capless_program_and_no_remote_ordinary(self):
        class Child:
            returncode=0;stdout=io.BytesIO()
            def communicate(self,timeout):assert timeout==3.0;return b'NFS_APPEND_PROBE_OK\n',None
        with patch.object(p.subprocess,'Popen',return_value=Child()) as spawn:
            p._ext_append_probe(SOURCE,self.lock)
            args,kw=spawn.call_args
            self.assertEqual(args[0][:5],['/usr/bin/python3','-I','-S','-B','-c'])
            self.assertEqual(args[0][-2],p._EXT_APPEND_PROBE_PROGRAM)
            request=json.loads(args[0][-1])
            self.assertEqual(request['writerWrapper'],'/mnt/homecloud-external-rw/nas')
            self.assertEqual(request['readerWrapper'],'/mnt/homecloud-external-append-read/nas')
            self.assertEqual(request['ipc'],'/run/homecloud-nfs-append/transport')
            self.assertEqual(request['source'],SOURCE)
            self.assertIsNone(request['physicalMounts'])
            self.assertEqual((kw['user'],kw['group'],kw['extra_groups']),(1001,65533,()))
            self.assertEqual(len(kw['pass_fds']),1)
            p._ext_append_probe(SOURCE,self.lock,physical_mounts=PAIR)
            self.assertEqual(json.loads(spawn.call_args.args[0][-1])['physicalMounts'],PAIR)
    def test_invalid_pair_refuses_before_subprocess(self):
        with patch.object(p.subprocess,'Popen') as spawn:
            for pair in ({'writer':PAIR['writer'],'reader':None},
                         {'writer':PAIR['writer'],'reader':PAIR['writer']},
                         {'writer':PAIR['writer'],'reader':{**PAIR['reader'],'devMinor':'55'}},
                         {'writer':{**PAIR['writer'],'mountId':'bad'},'reader':PAIR['reader']}):
                with self.assertRaises(ValueError):p._ext_append_probe(SOURCE,self.lock,physical_mounts=pair)
            spawn.assert_not_called()
    def test_shared_lock_retained_until_actual_hard_child_exit(self):
        held=[]
        class Stuck:
            returncode=None;stdout=io.BytesIO()
            def communicate(self,timeout):raise subprocess.TimeoutExpired('fixture',timeout)
            def kill(self):pass
            def wait(self,*args,**kw):raise AssertionError('must not wait for hard NFS')
        def launch(argv,**kw):held.append(os.dup(kw['pass_fds'][0]));return Stuck()
        try:
            with patch.object(p.subprocess,'Popen',side_effect=launch) as spawn:
                with self.assertRaisesRegex(ValueError,'deadline'):p._ext_append_probe(SOURCE,self.lock,physical_mounts=PAIR)
                with self.assertRaisesRegex(ValueError,'busy'):p._ext_append_probe(SOURCE,self.lock)
                self.assertEqual(spawn.call_count,1)
        finally:
            for fd in held:os.close(fd)

class AppendObservationTests(unittest.TestCase):
    def exercise(self, *, approved=False, incomplete=False, changed=False, malformed=False):
        placeholders={'rootHandleSha256':'0'*64,'markerHandleSha256':'1'*64,'stagingHandleSha256':'2'*64,'uploadHandleSha256':'3'*64}
        hashes=dict(zip(placeholders,('a'*64,'b'*64,'c'*64,'d'*64)))
        source=SOURCE if approved else dict(SOURCE,**placeholders)
        raw=json.dumps({'version':3,'serverDurability':'operator-confirmed-sync','exportIsolation':'operator-confirmed-no-alias','sources':[source]}).encode()
        profile=Path('/etc/homecloud/external-libraries-nfs-append.pending.json')
        pair=dict(PAIR,reader=None) if incomplete else PAIR
        output=b'NFS_APPEND_OBSERVATION '+json.dumps(hashes,sort_keys=True,separators=(',',':')).encode()+b'\n'
        if malformed:output+=b'unexpected'
        with (patch.object(p.os,'geteuid',return_value=0),patch.object(p.platform,'system',return_value='Linux'),
              patch.object(p,'_ext_read_profile',side_effect=[raw,b'changed' if changed else raw]),
              patch.object(p,'_ext_mountinfo',return_value='19 1 8:1 / / rw,relatime - ext4 /dev/fixture rw\n'),patch.object(p,'_ext_append_mount_pair',return_value=pair),
              patch.object(p,'_ext_locked_nfs_child',return_value=(output,0)) as run):
            if approved or incomplete or changed or malformed:
                with self.assertRaises(ValueError):p.observe_nfs_append_source(profile,'nas')
                self.assertEqual(run.call_count,0 if approved or incomplete else 1)
            else:
                self.assertEqual(p.observe_nfs_append_source(profile,'nas'),hashes)
                self.assertEqual(run.call_args.args[0],profile.parent/'external-nfs-probe.lock')
                self.assertEqual(run.call_args.args[1],p._EXT_APPEND_OBSERVE_PROGRAM)
                self.assertEqual(run.call_args.args[2]['physicalMounts'],PAIR)
                self.assertEqual(run.call_args.args[2]['source'],source)
    def test_explicit_placeholder_read_only_observation(self):self.exercise()
    def test_alternate_parent_and_remote_config_refused_before_any_profile_or_child(self):
        root='19 1 8:1 / / rw,relatime - ext4 /dev/fixture rw\n'
        for path,table in ((Path('/etc/alternate/external-libraries-nfs-append.pending.json'),root),
                           (Path('/etc/homecloud/external-libraries-nfs-append.pending.json'),root+'20 19 0:54 / /etc/homecloud rw - nfs4 10.77.0.1:/ rw\n'),
                           (Path('/etc/homecloud/external-libraries-nfs-append.pending.json'),root+'20 19 8:1 /other /etc/homecloud/external-nfs-probe.lock rw - ext4 /dev/fixture rw\n')):
            with self.subTest(path=path,table=table),patch.object(p.os,'geteuid',return_value=0),patch.object(p.platform,'system',return_value='Linux'),patch.object(p,'_ext_mountinfo',return_value=table),patch.object(p,'_ext_read_profile') as read,patch.object(p,'_ext_locked_nfs_child') as run:
                with self.assertRaises(ValueError):p.observe_nfs_append_source(path,'nas')
                read.assert_not_called();run.assert_not_called()
    def test_observation_rejects_approved_incomplete_changed_and_malformed(self):
        for options in ({'approved':True},{'incomplete':True},{'changed':True},{'malformed':True}):
            with self.subTest(options=options):self.exercise(**options)

class CaptureCapabilityTests(unittest.TestCase):
    def exercise(self, *, changed=False, incomplete=False, bad_result=False, foreign=False):
        import hashlib
        raw=json.dumps({'version':3,'serverDurability':'operator-confirmed-sync','exportIsolation':'operator-confirmed-no-alias','sources':[SOURCE]}).encode()
        profile=Path('/etc/homecloud/external-libraries-nfs-append.json')
        pair=dict(PAIR,reader=None) if incomplete else PAIR
        root='19 1 8:1 / / rw,relatime - ext4 /dev/fixture rw\n'
        output=b'NFS_CAPTURE_PROBE_OK\n' if not bad_result else b'NFS_APPEND_PROBE_OK\n'
        with (patch.object(p.os,'geteuid',return_value=0),patch.object(p.platform,'system',return_value='Linux'),
              patch.object(p,'_ext_read_profile',side_effect=[raw,b'changed' if changed else raw]),
              patch.object(p,'_ext_mountinfo',return_value=root),
              patch.object(p,'_ext_append_mount_pair',return_value=pair),
              patch.object(p,'_ext_locked_nfs_child',return_value=(output,0)) as run):
            if changed or incomplete or bad_result or foreign:
                with self.assertRaises(ValueError):p.observe_nfs_capture_capability(profile,'foreign' if foreign else 'nas')
                self.assertEqual(run.call_count,0 if incomplete or foreign else 1)
            else:
                result=p.observe_nfs_capture_capability(profile,'nas')
                self.assertEqual(result,{'format':'homecloud-nfs-capture-capability-v1','profileSha256':hashlib.sha256(raw).hexdigest(),
                    'sourceIdentity':p._ext_append_identity(SOURCE),'allocation':'native-fallocate-statx-v1'})
                self.assertEqual(run.call_args.args[0],profile.parent/'external-nfs-probe.lock')
                self.assertEqual(run.call_args.args[1],p._EXT_CAPTURE_PROBE_PROGRAM)
                self.assertEqual(run.call_args.args[2]['physicalMounts'],PAIR)
                self.assertEqual(run.call_args.args[2]['source'],SOURCE)
    def test_exact_explicit_capability(self):self.exercise()
    def test_invalid_or_changed_authority_refused(self):
        for options in ({'changed':True},{'incomplete':True},{'bad_result':True},{'foreign':True}):
            with self.subTest(options=options):self.exercise(**options)
    def test_no_alternate_or_mounted_profile(self):
        root='19 1 8:1 / / rw,relatime - ext4 /dev/fixture rw\n'
        for path,table in ((Path('/etc/alternate/external-libraries-nfs-append.json'),root),
                           (Path('/etc/homecloud/external-libraries-nfs-append.json'),root+'20 19 8:1 /other /etc/homecloud/external-libraries-nfs-append.json rw - ext4 /dev/fixture rw\n')):
            with self.subTest(path=path,table=table),patch.object(p.os,'geteuid',return_value=0),patch.object(p.platform,'system',return_value='Linux'),patch.object(p,'_ext_mountinfo',return_value=table),patch.object(p,'_ext_read_profile') as read,patch.object(p,'_ext_locked_nfs_child') as run:
                with self.assertRaises(ValueError):p.observe_nfs_capture_capability(path,'nas')
                read.assert_not_called();run.assert_not_called()

class AppendChildScopeTests(unittest.TestCase):
    def namespace(self):
        ns={'__name__':'synthetic-host-child'}
        exec(compile(p._EXT_APPEND_PROBE_PROGRAM.rsplit('try:append_main()',1)[0],'<signed-append-child>','exec'),ns)
        return ns
    def test_ordinary_probe_never_opens_export_or_capability(self):
        import sys
        ns=self.namespace();ns['check_privilege']=lambda:None
        paths={'/mnt/homecloud-external-rw/nas':10,'/mnt/homecloud-external-append-read/nas':20}
        ns['wrapper_fd']=lambda path:paths[path]
        ns['append_ipc_fd']=lambda path:30
        ns['wrapper_signature']=lambda fd:(1,fd,0o40755,'19')
        ns['append_physical_probe']=lambda *args,**kw:self.fail('ordinary must not touch NFS')
        ns['os']=SimpleNamespace(close=lambda fd:None)
        req={'writerWrapper':list(paths)[0],'readerWrapper':list(paths)[1],'ipc':'/run/homecloud-nfs-append/transport','source':SOURCE,'physicalMounts':None}
        with patch.object(sys,'argv',['child',json.dumps(req)]),patch.object(sys,'stdout',io.StringIO()) as out:
            ns['append_main']();self.assertEqual(out.getvalue(),'NFS_APPEND_PROBE_OK\n')
    def test_observe_child_checks_both_projections_never_creates_scratch(self):
        import sys
        ns={'__name__':'synthetic-observe-child'}
        exec(compile(p._EXT_APPEND_OBSERVE_PROGRAM.rsplit('try:append_observe_main()',1)[0],'<signed-append-observe-child>','exec'),ns)
        ns['check_privilege']=lambda:None
        paths={'/mnt/homecloud-external-rw/nas':10,'/mnt/homecloud-external-append-read/nas':20}
        ns['wrapper_fd']=lambda path:paths[path];ns['append_ipc_fd']=lambda path:30
        ns['wrapper_signature']=lambda fd:(1,fd,0o40755,'19')
        names={'export':101,'.homecloud-nfs-source':102,'.homecloud-nfs-staging':103,'Входящие':104}
        hashes={'rootHandleSha256':'a'*64,'markerHandleSha256':'b'*64,'stagingHandleSha256':'c'*64,'uploadHandleSha256':'d'*64}
        by_fd=dict(zip(names.values(),hashes.values()))
        ns['safe_open']=lambda fd,name,*args:names[name]
        ns['append_snapshot']=lambda fd,*args:(by_fd[fd],)
        seen=[]
        def prove(fd,source,expected,reader,capability=False):
            self.assertFalse(capability);self.assertEqual({k:source[k] for k in hashes},hashes);seen.append(reader);return tuple(hashes.values())
        ns['append_physical_probe']=prove
        ns['append_capability_probe']=lambda *args,**kw:self.fail('observer must not create scratch')
        ns['os']=SimpleNamespace(close=lambda fd:None,O_RDONLY=os.O_RDONLY,O_DIRECTORY=os.O_DIRECTORY,O_CLOEXEC=os.O_CLOEXEC,O_PATH=0x200000)
        source=dict(SOURCE,rootHandleSha256='0'*64,markerHandleSha256='1'*64,stagingHandleSha256='2'*64,uploadHandleSha256='3'*64)
        req={'writerWrapper':list(paths)[0],'readerWrapper':list(paths)[1],'ipc':'/run/homecloud-nfs-append/transport','source':source,'physicalMounts':PAIR}
        with patch.object(sys,'argv',['child',json.dumps(req)]),patch.object(sys,'stdout',io.StringIO()) as out:
            ns['append_observe_main']();self.assertEqual(out.getvalue(),'NFS_APPEND_OBSERVATION '+json.dumps(hashes,sort_keys=True,separators=(',',':'))+'\n')
        self.assertIn(True,seen);self.assertIn(False,seen)

    def test_fresh_absolute_wrapper_swap_fails_before_success(self):
        import sys
        ns=self.namespace();ns['check_privilege']=lambda:None
        counts={}
        def opened(path):
            counts[path]=counts.get(path,0)+1
            base=10 if '-rw/' in path else 20
            return base if counts[path]==1 else base+1
        ns['wrapper_fd']=opened;ns['append_ipc_fd']=lambda path:30
        ns['wrapper_signature']=lambda fd:(1,fd,0o40755,'19')
        ns['append_physical_probe']=lambda *args,**kw:('root','marker','stage','target')
        ns['os']=SimpleNamespace(close=lambda fd:None)
        req={'writerWrapper':'/mnt/homecloud-external-rw/nas','readerWrapper':'/mnt/homecloud-external-append-read/nas','ipc':'/run/homecloud-nfs-append/transport','source':SOURCE,'physicalMounts':PAIR}
        with patch.object(sys,'argv',['child',json.dumps(req)]),patch.object(sys,'stdout',io.StringIO()):
            with self.assertRaises(ValueError):ns['append_main']()

if __name__=='__main__':unittest.main()
