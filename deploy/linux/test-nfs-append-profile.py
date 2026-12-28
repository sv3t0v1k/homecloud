#!/usr/bin/env python3
"""Signed v3 planner tests: no real mount or user data."""
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('preflight',Path(__file__).with_name('preflight.py'))
p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
SOURCE={'version':3,'kind':'nfs4-appendonly','key':'nas','server':'10.77.0.1','exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys',
        'rootHandleSha256':'1'*64,'markerHandleSha256':'2'*64,'markerSha256':'3'*64,'stagingHandleSha256':'4'*64,
        'uploadDirectory':'Входящие','uploadHandleSha256':'5'*64}
P_LOCAL=Path('/etc/homecloud/external-libraries.json');P_NFS=Path('/etc/homecloud/external-libraries-nfs.json');P_APPEND=Path('/etc/homecloud/external-libraries-nfs-append.json')
RW=Path('/mnt/homecloud-external-rw/nas');RO=Path('/mnt/homecloud-external-append-read/nas');IPC=Path('/run/homecloud-nfs-append/transport')
ROOT='19 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n'
RUN='30 19 0:23 / /run rw,nosuid,nodev - tmpfs tmpfs rw\n'
SUPER='rw,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=10.77.0.1'
WRITER=f'42 19 0:54 / {RW}/export rw,nosuid,nodev,noexec - nfs4 10.77.0.1:/ {SUPER}\n'
READER=f'43 19 0:54 / {RO}/export ro,nosuid,nodev,noexec - nfs4 10.77.0.1:/ {SUPER}\n'
LOCAL={'version':1,'sources':[{'key':'disk','filesystemUuid':'12345678-1234-1234-1234-123456789abc','filesystemRoot':'/','filesystemType':'ext4','inode':'12','birthtimeNs':'123'}],'writers':['disk'],'guestRegistry':None}
LEGACY={'services':{'backend':{'environment':{'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[{"key":"disk","root":"/external-libraries/disk"}]','HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':'disk'},
                'volumes':[p._ext_bind('/mnt/homecloud-external/disk','/external-libraries/disk',True),p._ext_bind('/mnt/homecloud-external/disk','/external-deposits/disk',False)]}}}
NFS={'version':2,'kind':'nfs4-readonly','key':'oldnas','server':'10.77.0.1','exportPath':'/other','filesystemRoot':'/','minor':2,'security':'sys',
     'rootHandleSha256':'a'*64,'markerSha256':'b'*64}

def encoded(source=SOURCE,**kw):
    return json.dumps({'version':3,'sources':[source],'serverDurability':'operator-confirmed-sync','exportIsolation':'operator-confirmed-no-alias',**kw},sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()

class AppendProfileTests(unittest.TestCase):
    def test_exact_v3_identity_matches_utf8_typescript(self):
        self.assertEqual(p._ext_parse_append_profile(encoded()),{'nas':SOURCE})
        self.assertEqual(p._ext_append_identity(SOURCE),'nfs-append-v1:59d62db698188105022f91a34374633fb17a07a8906bab07497d85139640cdcc')
        with self.assertRaises(ValueError):p._ext_parse_nfs_profile(encoded())
    def test_refuses_unapproved_or_ambiguous_source(self):
        for change in ({'version':2},{'kind':'nfs4-readonly'},{'key':'../bad'},{'server':'127.0.0.1'},
                       {'security':'krb5'},{'exportPath':'/a/..'},{'uploadDirectory':'.homecloud-nfs-staging'},
                       {'uploadDirectory':'.homecloud-nfs-source'},{'uploadDirectory':'x/y'},{'uploadDirectory':'\ud800'},
                       {'rootHandleSha256':'4'*64},{'uploadHandleSha256':'2'*64},{'secret':'x'}):
            with self.subTest(change=change),self.assertRaises(ValueError):p._ext_parse_append_profile(encoded({**SOURCE,**change}))
        for raw in (encoded(serverDurability='unknown'),encoded(sources=[]),encoded(sources=[SOURCE,SOURCE]),b'{"version":3,"version":3,"sources":[]}'):
            with self.assertRaises(ValueError):p._ext_parse_append_profile(raw)
    def test_explicit_no_alias_topology_attestation_required(self):
        raw=json.loads(encoded());del raw['exportIsolation']
        with self.assertRaises(ValueError):p._ext_parse_append_profile(json.dumps(raw).encode())
        with self.assertRaises(ValueError):p._ext_parse_append_profile(encoded(exportIsolation='unknown'))
    def test_rw_and_readonly_projection_same_superblock_distinct_mounts(self):
        pair=p._ext_append_mount_pair(SOURCE,ROOT+RUN+WRITER+READER)
        self.assertEqual(pair,{'writer':{'mountId':'42','devMajor':'0','devMinor':'54'},'reader':{'mountId':'43','devMajor':'0','devMinor':'54'}})
        self.assertEqual(p._ext_append_mount_pair(SOURCE,ROOT+RUN),{'writer':None,'reader':None})
        for writer,reader in ((WRITER.replace('rw,nosuid','ro,nosuid'),READER),(WRITER,READER.replace('ro,nosuid','rw,nosuid')),
                              (WRITER,READER.replace('0:54','0:55')),(WRITER,READER.replace('43 19','42 19')),
                              (WRITER,READER.replace('rw,vers','ro,vers')),(WRITER.replace('hard','soft'),READER),
                              (WRITER+f'44 42 0:1 / {RW}/export/nested rw - tmpfs tmpfs rw\n',READER),
                              (WRITER,READER+READER.replace('43 19','44 19'))):
            with self.subTest(writer=writer,reader=reader),self.assertRaises(ValueError):
                p._ext_append_mount_pair(SOURCE,ROOT+RUN+writer+reader)
        with self.assertRaises(ValueError):
            p._ext_append_mount_pair(SOURCE,ROOT+RUN+f'44 19 0:55 / {RW.parent} rw - nfs4 10.77.0.2:/ {SUPER}\n'+WRITER+READER)
    def call_plan(self,*,append=True,mountinfo=ROOT+RUN+WRITER+READER,enrollment=False,local=None,nfs=None,source=SOURCE):
        profile=P_APPEND.with_name("external-libraries-nfs-append.pending.json") if enrollment else P_APPEND
        files={P_LOCAL:local,P_NFS:nfs,profile:encoded(source) if append else None}
        with (patch.object(p,'_ext_read_profile',side_effect=lambda path:files[path]),
              patch.object(p,'qualify_external_sources',return_value=LEGACY if local else None),
              patch.object(p,'_ext_mountinfo',return_value=mountinfo),
              patch.object(p,'_ext_append_probe',return_value=None) as probe):
            result=p.qualify_external_append_sources(P_LOCAL,P_NFS,profile,enrollment=enrollment)
            return result,probe.call_args_list
    def test_absence_preserves_legacy_bytes_and_never_probes(self):
        self.assertEqual(self.call_plan(append=False,local=json.dumps(LOCAL).encode()),(LEGACY,[]))
    def test_deterministic_offline_and_isolated_writer(self):
        a,calls=self.call_plan();b,offline=self.call_plan(mountinfo=ROOT+RUN)
        self.assertEqual(a,b);self.assertIsNone(calls[0].kwargs['physical_mounts']);self.assertIsNone(offline[0].kwargs['physical_mounts'])
        backend=a['services']['backend'];writer=a['services']['nfs-append-writer']
        self.assertEqual(json.loads(backend['environment']['HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES']),[SOURCE])
        self.assertEqual(json.loads(writer['environment']['HOMECLOUD_NFS_APPEND_WRITER_SOURCES']),[SOURCE])
        self.assertEqual(backend['environment']['HOMECLOUD_EXTERNAL_LIBRARY_WRITERS'],'')
        self.assertEqual(backend['volumes'],[p._ext_bind(RO,'/external-libraries-append/nas',True),p._ext_bind(IPC,'/run/homecloud-nfs-append',True)])
        self.assertEqual(writer['volumes'],[p._ext_bind(RW,'/external-libraries-rw/nas',False),p._ext_bind(IPC,'/run/homecloud-nfs-append',False)])
        self.assertEqual(writer['network_mode'],'none');self.assertEqual(writer['user'],'1001:65533')
        self.assertEqual(writer['cap_drop'],['ALL']);self.assertTrue(writer['read_only'])
        self.assertIn('no-new-privileges:true',writer['security_opt']);self.assertNotIn('ports',writer)
        self.assertEqual(writer['entrypoint'],['/usr/local/bin/node','/app/dist/external-libraries/nfs-append/nfs-append-writer-entry.js'])
        self.assertEqual(writer['command'],[])
        self.assertEqual(writer['image'],'${RELEASE_BACKEND_IMAGE}')
    def test_capture_projection_preserves_ordinary_plan_and_exact_pair(self):
        import copy, hashlib
        plan,_=self.call_plan();base=copy.deepcopy(plan);raw=encoded()
        proof={'format':'homecloud-nfs-capture-capability-v1','profileSha256':hashlib.sha256(raw).hexdigest(),
               'sourceIdentity':p._ext_append_identity(SOURCE),'allocation':'native-fallocate-statx-v1'}
        receipt=(json.dumps(proof,sort_keys=True,separators=(',',':'))+'\n').encode()
        projected=p.project_qualified_capture_envelope(plan,raw,receipt)
        self.assertEqual(plan,base)
        reader='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES';writer='HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES'
        self.assertEqual(projected['services']['backend']['environment'][reader],projected['services']['nfs-append-writer']['environment'][writer])
        descriptor={'protocol':'append-resumable-v1','sourceIdentity':proof['sourceIdentity'],
                    **{k:SOURCE[k] for k in ('rootHandleSha256','markerHandleSha256','markerSha256','stagingHandleSha256','uploadHandleSha256')}}
        self.assertEqual(projected['services']['backend']['environment'].pop(reader),json.dumps([descriptor],sort_keys=True,separators=(',',':')))
        projected['services']['nfs-append-writer']['environment'].pop(writer)
        self.assertEqual(projected,base)
        for wrong in (dict(proof,allocation='sparse'),dict(proof,sourceIdentity='foreign'),dict(proof,profileSha256='0'*64),dict(proof,extra=True)):
            with self.assertRaises(ValueError):p.project_qualified_capture_envelope(plan,raw,(json.dumps(wrong,sort_keys=True,separators=(',',':'))+'\n').encode())
        for wrong in (receipt[:-1],receipt+b' ',b'{"format":"unexpected","format":"homecloud-nfs-capture-capability-v1"}'):
            with self.assertRaises(ValueError):p.project_qualified_capture_envelope(plan,raw,wrong)
        for modified in (encoded(dict(SOURCE,uploadDirectory='other')),raw+b' '):
            with self.assertRaises(ValueError):p.project_qualified_capture_envelope(plan,modified,receipt)
        for service,key in (('backend','HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES'),('nfs-append-writer','HOMECLOUD_NFS_APPEND_WRITER_SOURCES')):
            altered=copy.deepcopy(plan);altered['services'][service]['environment'][key]='[]'
            with self.assertRaises(ValueError):p.project_qualified_capture_envelope(altered,raw,receipt)
        altered=copy.deepcopy(plan);altered['services']['backend']['environment'][reader]='[]'
        with self.assertRaises(ValueError):p.project_qualified_capture_envelope(altered,raw,receipt)

    def test_enrollment_requires_both_and_probe_physical_pair(self):
        for table in (ROOT+RUN,ROOT+RUN+WRITER,ROOT+RUN+READER):
            with self.assertRaises(ValueError):self.call_plan(enrollment=True,mountinfo=table)
        plan,calls=self.call_plan(enrollment=True)
        self.assertEqual(calls[0].kwargs['physical_mounts'],p._ext_append_mount_pair(SOURCE,ROOT+RUN+WRITER+READER))
        self.assertEqual(plan,self.call_plan()[0])
    def test_distinct_lexical_pseudo_paths_on_same_server_never_allow_append_enrollment(self):
        raw=json.dumps({'version':2,'sources':[NFS]}).encode()
        table=ROOT+RUN+WRITER.replace('10.77.0.1:/ ','10.77.0.1:/published/child ')+READER.replace('10.77.0.1:/ ','10.77.0.1:/published/child ')
        old='44 19 0:55 / /mnt/homecloud-external/oldnas/export ro,nosuid,nodev,noexec - nfs4 10.77.0.1:/other ro,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=10.77.0.1\n'
        with self.assertRaises(ValueError):self.call_plan(nfs=raw,source={**SOURCE,'exportPath':'/published/child'},enrollment=True,mountinfo=table+old)
    def test_distinct_v2_server_must_be_live_and_not_share_runtime_device_at_enrollment(self):
        other={**NFS,'server':'10.77.0.2'}
        raw=json.dumps({'version':2,'sources':[other]}).encode()
        old=f'44 19 0:55 / /mnt/homecloud-external/oldnas/export ro,nosuid,nodev,noexec - nfs4 10.77.0.2:/other ro,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=10.77.0.2\n'
        table=ROOT+RUN+WRITER+READER
        with self.assertRaises(ValueError):self.call_plan(nfs=raw,enrollment=True,mountinfo=table)
        with self.assertRaises(ValueError):self.call_plan(nfs=raw,enrollment=True,mountinfo=table+old.replace('0:55','0:54'))
        with self.assertRaises(ValueError):self.call_plan(nfs=raw,mountinfo=table+old.replace('0:55','0:54'))
        enrolled,_=self.call_plan(nfs=raw,enrollment=True,mountinfo=table+old)
        self.assertIn('nfs-append-writer',enrolled['services'])
        ordinary,_=self.call_plan(nfs=raw,mountinfo=table)
        self.assertEqual(enrolled,ordinary)
    def test_local_and_ro_cannot_overlap_writable_export(self):
        with self.assertRaises(ValueError):self.call_plan(local=json.dumps(LOCAL).encode(),source={**SOURCE,'key':'disk'})
        raw=json.dumps({'version':2,'sources':[NFS]}).encode()
        with self.assertRaises(ValueError):self.call_plan(nfs=raw)
        # Another server, independent root/marker, preserve legacy local writer exactly.
        mixed,_=self.call_plan(local=json.dumps(LOCAL).encode(),nfs=json.dumps({'version':2,'sources':[{**NFS,'server':'10.77.0.2'}]}).encode())
        self.assertEqual(mixed['services']['backend']['environment']['HOMECLOUD_EXTERNAL_LIBRARY_WRITERS'],'disk')
        self.assertEqual(mixed['services']['backend']['volumes'][:2],LEGACY['services']['backend']['volumes'])

if __name__=='__main__':unittest.main()
