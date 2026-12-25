#!/usr/bin/env python3
"""NFS reference-only ordinary recovery; no NAS access or mount authority."""
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import tarfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
import recovery_config as config
import recovery_storage as storage
spec = importlib.util.spec_from_file_location('backup_production_nfs_reference', SCRIPTS/'backup-production.py')
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)

SOURCE = {'version':2,'kind':'nfs4-readonly','key':'nas','server':'10.77.0.1',
          'exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys',
          'rootHandleSha256':'a'*64,'markerSha256':'b'*64}
NFS_ID = 'nfs-v1:' + hashlib.sha256(
    b'["nfs-v1","nas","10.77.0.1","/","/",2,"sys","'+b'a'*64+b'","'+b'b'*64+b'"]'
).hexdigest()
AUTHORITY = 'c'*64
NFS = {'nfs_authority_sha256':AUTHORITY,'nfs_sources':[
    {'source_key':'nas','source_identity':NFS_ID,'contents':'reference-only'}]}
GENERATION = 'hc_20261222T123456Z_'+'d'*16
PROJECT = 'hc-ordinary'
LOCAL = {'source_key':'photos','source_authority':'e'*64,
         'generation':'hc_20261222T120300Z_'+'f'*16,
         'index_sha256':'1'*64,'sha256':'2'*64,'size':103}
LOCAL_ENTRY = {'key':'photos','root':'/external-libraries/photos','source':'/dev/vdd',
               'filesystemType':'ext4','filesystemRoot':'/folder',
               'filesystemUuid':'035e865b-6eaa-4ac7-a2db-5fe3d45b061c',
               'device':'11','inode':'16346','birthtimeNs':'1423456782123010000'}

def binding(*, local=False):
    env = {'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':json.dumps([LOCAL_ENTRY] if local else []),
           'HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES':json.dumps([SOURCE],sort_keys=True,separators=(',',':'))}
    volumes = [{'type':'bind','source':'/mnt/homecloud-external/nas',
                'target':'/external-libraries/nas','read_only':True,
                'bind':{'create_host_path':False}}]
    if local:
        volumes.append({'type':'bind','source':'/mnt/homecloud-external/photos',
                        'target':LOCAL_ENTRY['root'],'read_only':True,'bind':{'create_host_path':False}})
    return {'authority_sha256':AUTHORITY,'backend':{'environment':env,'volumes':volumes}}

def reference(*,local=False,nfs=True):
    return {'format':'homecloud-app-external-references-v2' if nfs else 'homecloud-app-external-references-v1',
            'generation':GENERATION,'project':PROJECT,'sources':[LOCAL] if local else [],
            **(copy.deepcopy(NFS) if nfs else {})}

def receipt(ref):
    return json.dumps({'format':'homecloud-ordinary-recovery-verification-v1',
                       'channel':'test','capture_manifest_sha256':'3'*64,
                       'application_cipher':{'sha256':'4'*64,'size':373},
                       'reference':ref},sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()+b'\n'

class NfsRecoveryReferenceTests(unittest.TestCase):
    def setUp(self):
        # Linux mount table fixture for portable tests. The alternate mount
        # test replaces it, and Linux integration uses the actual kernel table.
        guard=patch.object(storage,'reference_mountinfo',return_value='1 0 8:1 / / rw - ext4 /dev/fixture rw\n')
        guard.start()
        self.addCleanup(guard.stop)

    def validate(self, ref, expected=NFS, *, local=False):
        return backup.parse_ordinary_verification_receipt(
            receipt(ref),channel='test',project=PROJECT,generation=GENERATION,
            expected_source_authorities={'photos':LOCAL['source_authority']} if local else {},
            expected_nfs=expected,
        )

    def test_signed_nfs_only_binding_plans_no_byte_sources(self):
        external=binding()
        # The signed admission output is all that recovery may read here.
        with patch.object(Path,'stat',side_effect=AssertionError('NAS access')), \
             patch.object(Path,'resolve',side_effect=AssertionError('NAS access')):
            self.assertEqual(config.ordinary_ssd_external_entries(external),[])
            self.assertEqual(config.ordinary_ssd_live_sources(external,[]),{})
            self.assertEqual(config.ordinary_ssd_nfs_references(external),NFS)
            self.assertEqual(config.ordinary_ssd_nfs_wrapper_paths(external),['/mnt/homecloud-external/nas'])

    def test_mixed_binding_keeps_local_scope_and_refuses_nfs_byte_alias(self):
        external=binding(local=True)
        self.assertEqual(config.ordinary_ssd_external_entries(external),[LOCAL_ENTRY])
        self.assertEqual(config.ordinary_ssd_live_sources(external,[LOCAL_ENTRY]),
                         {'photos':'/mnt/homecloud-external/photos'})
        self.assertEqual(config.ordinary_ssd_nfs_references(external),NFS)
        external['backend']['volumes'][0]['read_only']=False
        with self.assertRaises(config.ConfigError):
            config.ordinary_ssd_nfs_wrapper_paths(external)

    def test_nfs_only_and_mixed_receipts_bind_same_signed_scope(self):
        for local in (False,True):
            ref=reference(local=local)
            self.assertEqual(self.validate(ref,local=local)['reference'],ref)
            self.assertEqual(backup.ordinary_nfs_result(ref),
                             {'reference_only_nfs_sources':1,'nfs_contents_included':False})

    def test_v1_legacy_unchanged_and_missing_or_changed_nfs_fail_closed(self):
        old=reference(local=True,nfs=False)
        self.assertEqual(self.validate(old,None,local=True)['reference'],old)
        self.assertEqual(backup.ordinary_nfs_result(old),{})
        with self.assertRaises(ValueError): self.validate(old,local=True)
        with self.assertRaises(ValueError): self.validate(reference(),None)
        for field in ('identity','authority','omitted','forged-copy','duplicate','path'):
            bad=reference()
            if field=='identity': bad['nfs_sources'][0]['source_identity']='nfs-v1:'+'0'*64
            elif field=='authority': bad['nfs_authority_sha256']='0'*64
            elif field=='omitted': bad['nfs_sources']=[]
            elif field=='forged-copy': bad['nfs_sources'][0]['contents']='copied'
            elif field=='duplicate': bad['nfs_sources']*=2
            else: bad['nfs_sources'][0]['path']='/mnt/nas'
            with self.subTest(field=field),self.assertRaises(ValueError): self.validate(bad)

    def test_reference_wrapper_fence_never_reads_export_and_allows_unrelated_same_device(self):
        with tempfile.TemporaryDirectory() as work:
            root=Path(work).resolve()
            data=root/'data'; data.mkdir()
            wrapper=root/'wrapper'; wrapper.mkdir()
            export=wrapper/'export'; export.mkdir()
            unrelated=root/'other'; unrelated.mkdir()
            backend={'Id':'5'*64,'Image':'6'*64,
                     'State':{'Running':False,'Restarting':False,'Paused':False,'Status':'exited'}}
            writer={'Id':'7'*64,'Config':{'Labels':{}},
                    'Mounts':[{'Type':'bind','RW':True,'Source':str(unrelated)}]}
            snapshot={'container_id':'5'*64,'image_id':'6'*64,'project':PROJECT,'source':str(data)}
            original=Path.stat
            def stat(path,*args,**kwargs):
                if path == export or export in path.parents:
                    raise AssertionError('remote path accessed')
                return original(path,*args,**kwargs)
            with patch.object(storage,'query',side_effect=[[backend],writer['Id'],[writer]]), \
                 patch.object(storage,'verify_backup_inhibitor'),patch.object(storage,'docker_command',return_value=['docker']), \
                 patch.object(Path,'stat',stat):
                self.assertEqual(storage.verify_backup_writers(snapshot,reference_external_roots=(wrapper,)),backend)
            writer['Mounts'][0]['Source']=str(export/'child')
            with patch.object(storage,'query',side_effect=[[backend],writer['Id'],[writer]]), \
                 patch.object(storage,'verify_backup_inhibitor'),patch.object(storage,'docker_command',return_value=['docker']), \
                 patch.object(Path,'stat',stat),self.assertRaises(storage.StorageError):
                storage.verify_backup_writers(snapshot,reference_external_roots=(wrapper,))

    def test_reference_path_does_not_normalize_away_symlink_into_export(self):
        with tempfile.TemporaryDirectory() as work:
            root=Path(work).resolve()
            wrapper=root/'wrapper'; wrapper.mkdir()
            export=wrapper/'export'; export.mkdir()
            actual=export/'dir'; actual.mkdir()
            (root/'alias').symlink_to(actual,target_is_directory=True)
            (root/'unrelated').mkdir()
            # Resolving the kernel path must reach the remote alias first, not
            # pretend '..' belongs to the purely lexical local prefix.
            source=str(root/'alias')+'/../unrelated'
            original=Path.lstat
            def checked_lstat(path,*args,**kwargs):
                if path == export or export in path.parents:
                    raise AssertionError('remote path accessed')
                return original(path,*args,**kwargs)
            with patch.object(Path,'lstat',checked_lstat), self.assertRaises(storage.StorageError):
                storage.reference_safe_writer_path(source,(wrapper,))
            self.assertNotEqual(storage.reference_safe_writer_path(str(root/'unrelated'),(wrapper,)),wrapper)

    def test_alternate_nfs_mount_alias_fails_before_remote_metadata(self):
        with tempfile.TemporaryDirectory() as work:
            root=Path(work).resolve()
            wrapper=root/'wrapper'; wrapper.mkdir()
            alias=root/'nas-alias'; alias.mkdir()
            original=Path.lstat
            def checked_lstat(path,*args,**kwargs):
                if path == alias or alias in path.parents:
                    raise AssertionError('remote alias accessed')
                return original(path,*args,**kwargs)
            inventory=('1 0 8:1 / / rw - ext4 /dev/fixture rw\n'
                       f'9 1 0:54 / {alias} rw - nfs4 10.77.0.1:/ rw,vers=4.2,hard\n')
            with patch.object(storage,'reference_mountinfo',create=True,return_value=inventory), \
                 patch.object(Path,'lstat',checked_lstat), self.assertRaises(storage.StorageError):
                storage.reference_safe_writer_path(str(alias/'file'),(wrapper,))

    def test_mountinfo_strict_paths_autofs_and_stacked_remote_alias(self):
        local='1 0 8:1 / / rw - ext4 /dev/fixture rw\n'
        # Kernel path escaping must not hide an alternate bind, including
        # a stacked local mount at the same path or an automount trigger.
        remote='9 1 0:54 / /mnt/nas\\040alias rw - nfs4 10.77.0.1:/ rw,hard\n'
        top='10 9 8:1 / /mnt/nas\\040alias rw - ext4 /dev/fixture rw\n'
        trigger='11 1 0:55 / /mnt/auto rw - autofs systemd-1 rw\n'
        blocked=storage.reference_blocked_mounts(local+remote+top+trigger)
        self.assertEqual(blocked,{Path('/mnt/nas alias'),Path('/mnt/auto')})
        storage.reference_require_local(Path('/mnt/other'),blocked)
        for path in ('/mnt/nas alias/file','/mnt/auto/export'):
            with self.subTest(path=path),self.assertRaises(storage.StorageError):
                storage.reference_require_local(Path(path),blocked)
        for invalid in ('','no mount table',remote,local+remote+remote,
                        local+remote.replace('\\040','\\777')):
            with self.subTest(invalid=invalid),self.assertRaises(storage.StorageError):
                storage.reference_blocked_mounts(invalid)

    def test_kernel_nsfs_network_namespace_root_preserves_remote_fence(self):
        local='1 0 8:1 / / rw - ext4 /dev/fixture rw\n'
        netns1='71 1 0:4 net:[4026532994] /run/docker/netns/e50c52ceee86 rw - nsfs nsfs rw\n'
        netns2='72 1 0:4 net:[4026532708] /run/docker/netns/89afe56aabfb rw - nsfs nsfs rw\n'
        remote='73 1 0:54 / /mnt/nas-alias rw - nfs4 10.77.0.1:/ rw,hard\n'
        self.assertEqual(storage.reference_blocked_mounts(local+netns1+netns2+remote),
                         {Path('/mnt/nas-alias')})
        for invalid in (
                netns1.replace(' - nsfs nsfs ', ' - nfs4 10.77.0.1:/ '),
                netns1.replace('net:[4026532994]', 'arbitrary-relative'),
                netns1.replace('net:[4026532994]', 'net:[0]'),
                netns1.replace('net:[4026532994]', 'net:[4026532994]/..'),
                netns1.replace('net:[4026532994]', 'net:[abc]'),
                netns1.replace('/run/docker/netns/e50c52ceee86', 'net:[4026532994]'),
                netns1.replace('net:[4026532994]', 'net:[4026532994]\\777'),
        ):
            with self.subTest(invalid=invalid),self.assertRaises(storage.StorageError):
                storage.reference_blocked_mounts(local+invalid)

    def test_nested_writer_check_inherits_reference_scope_and_does_not_stat_alias(self):
        import os
        with tempfile.TemporaryDirectory() as work:
            root=Path(work).resolve()
            data=root/'data'; data.mkdir()
            wrapper=root/'wrapper'; wrapper.mkdir()
            alias=root/'nas-alias'; alias.mkdir()
            backend={'Id':'5'*64,'Image':'6'*64,
                     'State':{'Running':False,'Restarting':False,'Paused':False,'Status':'exited'}}
            writer={'Id':'7'*64,'Config':{'Labels':{}},
                    'Mounts':[{'Type':'bind','RW':True,'Source':str(alias/'file')}]}
            snapshot={'container_id':'5'*64,'image_id':'6'*64,'project':PROJECT,'source':str(data)}
            inventory=('1 0 8:1 / / rw - ext4 /dev/fixture rw\n'
                       f'9 1 0:54 / {alias} rw - nfs4 10.77.0.1:/ rw,hard\n')
            approved={'compose_argv':['signed-compose'],'plan':{'manual_nfs_wrapper_paths':[str(wrapper)]}}
            original=Path.lstat
            def checked_lstat(path,*args,**kwargs):
                if path == alias or alias in path.parents:
                    raise AssertionError('remote alias accessed')
                return original(path,*args,**kwargs)
            with patch.dict(os.environ,{},clear=True), \
                 patch.object(config,'load_ordinary_ssd_recovery_config',return_value=approved), \
                 patch.object(storage,'verify_user_recovery_locks',return_value=(11,12)), \
                 patch.object(storage,'query',side_effect=[[backend],writer['Id'],[writer]]), \
                 patch.object(storage,'verify_backup_inhibitor'), \
                 patch.object(storage,'docker_command',return_value=['docker']), \
                 patch.object(storage,'reference_mountinfo',return_value=inventory), \
                 patch.object(Path,'lstat',checked_lstat):
                with config.ordinary_recovery_commands({},approved,action='backup',generation=None):
                    self.assertEqual(config.checked_ordinary_reference_scope(),(wrapper,))
                    # Existing nested completion helpers call the old shape.
                    with self.assertRaises(storage.StorageError):
                        storage.verify_backup_writers(snapshot)
                self.assertEqual(config.checked_ordinary_reference_scope(),())

    def test_nfs_only_capture_never_selects_external_byte_receipts(self):
        plan={'manual_external_entries':[],'manual_nfs_reference':NFS}
        approved={'plan':plan,'intent':{'external':{'authority_sha256':AUTHORITY},'project':PROJECT}}
        with patch.object(config,'load_signed_recovery_preflight',return_value={}), \
             patch.object(storage,'read_user_recovery_file',side_effect=AssertionError('unexpected byte receipt')):
            self.assertEqual(backup.load_ordinary_capture_references({},approved,Path('/signed'),{},'test'),[])

    def test_v2_archive_materializes_only_application_members(self):
        with tempfile.TemporaryDirectory() as work:
            root=Path(work)
            stamp='20261222_123456_1234abcd'
            names=[f'homecloud_{stamp}.meta',f'homecloud_{stamp}.meta.sha256',
                   f'homecloud_db_{stamp}.sql.gz',f'homecloud_storage_{stamp}.tar.gz']
            paths=[root/name for name in names]
            for i,path in enumerate(paths): path.write_bytes(bytes([i]))
            output=root/'output'; output.mkdir()
            ref=reference(local=True)
            package=root/'application.tar'
            with tarfile.open(package,'w') as archive:
                backup.write_application_members(archive,paths,reference=ref)
            with tarfile.open(package) as archive:
                self.assertEqual(set(archive.getnames()),set(names)|{'external-sources.json'})
                self.assertEqual(json.load(archive.extractfile('external-sources.json')),ref)
                backup.extract_application_members(archive,output,expected=ref)
            self.assertEqual({p.name:p.read_bytes() for p in output.iterdir()},
                             {p.name:p.read_bytes() for p in paths})
            fresh=root/'fresh'; fresh.mkdir()
            with tarfile.open(package) as archive, self.assertRaises(ValueError):
                backup.extract_application_members(archive,fresh,expected=reference(local=True,nfs=False))
            self.assertEqual(list(fresh.iterdir()),[])

if __name__=='__main__': unittest.main()
