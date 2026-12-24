#!/usr/bin/env python3
"""Pure host v2 profile/overlay fixtures; never mount or access a real NFS."""
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('preflight',Path(__file__).with_name('preflight.py'))
p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
SOURCE={'version':2,'kind':'nfs4-readonly','key':'nas','server':'10.77.0.1','exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys','rootHandleSha256':'a'*64,'markerSha256':'b'*64}
LOCAL={'version':1,'sources':[{'key':'disk','filesystemUuid':'12345678-1234-1234-1234-123456789abc','filesystemRoot':'/','filesystemType':'ext4','inode':'12','birthtimeNs':'123'}],'writers':['disk'],'guestRegistry':None}
LOCAL_RAW=json.dumps(LOCAL).encode()
P_LOCAL=Path('/etc/homecloud/external-libraries.json');P_NFS=Path('/etc/homecloud/external-libraries-nfs.json')
BASE=Path('/mnt/homecloud-external/nas');ROOT='19 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n'
NFS=f'42 19 0:54 / {BASE}/export ro,nosuid,nodev,noexec - nfs4 10.77.0.1:/ ro,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=10.77.0.1\n'
LOCAL_PLAN={'services':{'backend':{'environment':{'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[{"key":"disk","root":"/external-libraries/disk"}]','HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':'disk'},'volumes':[p._ext_bind('/mnt/homecloud-external/disk','/external-libraries/disk',True),p._ext_bind('/mnt/homecloud-external/disk','/external-deposits/disk',False)]}}}

def encoded(*sources): return json.dumps({'version':2,'sources':list(sources)},sort_keys=True,separators=(',',':')).encode()

class NfsProfileTests(unittest.TestCase):
    def test_exact_profile_and_stable_old_local_path(self):
        self.assertEqual(p._ext_parse_nfs_profile(encoded(SOURCE)),{'nas':SOURCE})
        with patch.object(p,'_ext_read_profile',side_effect=lambda path: LOCAL_RAW if path==P_LOCAL else None),patch.object(p,'qualify_external_profile',return_value=LOCAL_PLAN) as legacy:
            self.assertEqual(p.qualify_external_sources(P_LOCAL,P_NFS),LOCAL_PLAN)
            legacy.assert_called_once_with(P_LOCAL,protected_paths=())
    def test_duplicate_invalid_or_mutable_claims_refused(self):
        for update in ({'version':1},{'kind':'nfs-rw'},{'key':'../local'},{'server':'example.org'},{'server':'127.0.0.1'},{'server':'010.77.0.1'},{'server':'224.1.1.1'},{'exportPath':'/a//b'},{'filesystemRoot':'/a/../b'},{'minor':1},{'security':'krb5'},{'rootHandleSha256':'A'*64},{'markerSha256':''},{'hostPath':'/etc'},{'password':'no'},{'runtimeMountId':'42'}):
            with self.subTest(update=update),self.assertRaises(ValueError):
                p._ext_parse_nfs_profile(encoded({**SOURCE,**update}))
        for raw in (encoded(),encoded(SOURCE,SOURCE),encoded(SOURCE,{**SOURCE,'key':'copy'}),encoded(SOURCE,{**SOURCE,'key':'nested','exportPath':'/x','markerSha256':'c'*64}),b'{"version":2,"version":2,"sources":[]}'):
            with self.assertRaises(ValueError):p._ext_parse_nfs_profile(raw)
    def test_mountinfo_offline_allowed_only_as_absence(self):
        self.assertIsNone(p._ext_nfs_mount(BASE,SOURCE,ROOT))
        observed=p._ext_nfs_mount(BASE,SOURCE,ROOT+NFS)
        self.assertEqual(observed,{'mountId':'42','devMajor':'0','devMinor':'54'})
        for changed in (NFS.replace('ro,nosuid','rw,nosuid'),NFS.replace(',noexec',''),NFS.replace(' nfs4 ',' ext4 '),NFS.replace('10.77.0.1:/','10.77.0.2:/'),NFS.replace('vers=4.2','vers=4.1'),NFS.replace('hard','soft'),NFS.replace('lookupcache=none','lookupcache=all'),NFS.rstrip()+',nocto\n',NFS.rstrip()+',addr=10.77.0.2\n',NFS+NFS.replace('42 19','43 19'),NFS+f'44 42 0:1 / {BASE}/export/child rw - tmpfs tmpfs rw\n',f'55 19 0:2 / {BASE}/other rw - tmpfs tmpfs rw\n'):
            with self.subTest(changed=changed),self.assertRaises(ValueError):p._ext_nfs_mount(BASE,SOURCE,ROOT+changed)
        with self.assertRaises(ValueError):p._ext_nfs_mount(BASE,SOURCE,ROOT+f'28 19 0:56 / {BASE.parent} ro - nfs4 10.77.0.2:/ ro,vers=4.2\n'+NFS)
    def qualify(self, *,local=None,mountinfo=ROOT+NFS,enrollment=False,profiles=(SOURCE,),probe_result=None):
        raw=encoded(*profiles)
        files={P_LOCAL:local,P_NFS:raw}
        with (patch.object(p,'_ext_read_profile',side_effect=lambda path:files[path]),
              patch.object(p,'qualify_external_profile',return_value=LOCAL_PLAN),
              patch.object(p,'_ext_mountinfo',return_value=mountinfo),
              patch.object(p,'_ext_nfs_probe',return_value=probe_result) as probe):
            result=p.qualify_external_sources(P_LOCAL,P_NFS,enrollment=enrollment)
            return result,probe.call_args_list
    def test_nfs_only_projection_is_reproducible_offline_and_no_writer(self):
        online,probes=self.qualify();offline,off_probes=self.qualify(mountinfo=ROOT)
        self.assertEqual(online,offline)
        backend=online['services']['backend'];env=backend['environment']
        self.assertEqual(env['HOMECLOUD_EXTERNAL_LIBRARY_SOURCES'],'[]')
        self.assertEqual(env['HOMECLOUD_EXTERNAL_LIBRARY_WRITERS'],'')
        self.assertEqual(json.loads(env['HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES']),[SOURCE])
        self.assertEqual(backend['volumes'],[p._ext_bind(BASE,'/external-libraries/nas',True)])
        # Ordinary qualification performs only bounded local wrapper probe; no
        # NFS filesystem syscall or physical identity lookup under host locks.
        self.assertIsNone(probes[0].kwargs['physical_mount']);self.assertIsNone(off_probes[0].kwargs['physical_mount'])
    def test_mixed_preserves_local_v1_and_never_uses_nfs_as_writer(self):
        mixed,_=self.qualify(local=LOCAL_RAW)
        backend=mixed['services']['backend']
        self.assertEqual(backend['environment']['HOMECLOUD_EXTERNAL_LIBRARY_SOURCES'],LOCAL_PLAN['services']['backend']['environment']['HOMECLOUD_EXTERNAL_LIBRARY_SOURCES'])
        self.assertEqual(backend['environment']['HOMECLOUD_EXTERNAL_LIBRARY_WRITERS'],'disk')
        self.assertEqual(backend['volumes'][:-1],LOCAL_PLAN['services']['backend']['volumes'])
        with self.assertRaises(ValueError):self.qualify(local=LOCAL_RAW,profiles=({**SOURCE,'key':'disk'},))
    def test_enrollment_requires_live_mount_and_bounded_identity_probe(self):
        with self.assertRaises(ValueError):self.qualify(enrollment=True,mountinfo=ROOT)
        enrolled,probes=self.qualify(enrollment=True)
        self.assertEqual(probes[0].kwargs['physical_mount'],{'mountId':'42','devMajor':'0','devMinor':'54'})
        self.assertEqual(enrolled,self.qualify()[0])

if __name__=='__main__':unittest.main()
