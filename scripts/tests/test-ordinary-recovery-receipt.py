#!/usr/bin/env python3
"""Independent root receipt boundaries for ordinary encrypted recovery."""
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
spec = importlib.util.spec_from_file_location('backup_production_ordinary_receipt',SCRIPTS/'backup-production.py')
coordinator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(coordinator)
import recovery_config
import recovery_storage

preflight_spec = importlib.util.spec_from_file_location('signed_preflight_fixture',SCRIPTS.parent/'deploy/linux/preflight.py')
preflight = importlib.util.module_from_spec(preflight_spec)
preflight_spec.loader.exec_module(preflight)



class OrdinaryRecoveryReceipt(unittest.TestCase):
    def setUp(self):
        self.generation='hc_20261222T123456Z_'+'a'*16
        self.application_ref={'format':'homecloud-app-external-references-v1',
                              'generation':self.generation,'project':'hc-ordinary',
                              'sources':[{'source_key':'photos','source_authority':'c'*64,
                                          'generation':'hc_20261222T120300Z_'+'b'*16,
                                          'index_sha256':'d'*64,'sha256':'e'*64,'size':103}]}
        self.record={'format':'homecloud-ordinary-recovery-verification-v1',
                     'channel':'test','capture_manifest_sha256':'f'*64,
                     'application_cipher':{'sha256':'b'*64,'size':373},
                     'reference':self.application_ref}
        self.intent={'action':'validate','generation':self.generation,'channel':'test','project':'hc-ordinary',
                     'manifest_sha256':'7'*64}
        self.authorities={'photos':'c'*64}
        self.environment={'fixture':'trusted test'}
        def export(record):
            return json.dumps(record,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()+b'\n'
        self.export=export
        for owner,name,options in (
            (recovery_config,'read_manual_ssd_recovery_intent',{'return_value':self.intent}),
            (recovery_storage,'verify_user_recovery_identity',{'return_value':(
                 {'UPDATE_CHANNEL':'test','COMPOSE_PROJECT_NAME':'hc-ordinary'},
                 {'manifest_sha256':'7'*64})}),
            (recovery_storage,'read_user_recovery_file',{'side_effect':lambda *_:export(self.record)}),
            (recovery_storage,'verify_user_recovery_locks',{'return_value':(11,12)}),
            (recovery_storage,'qualified_state_path',{}),
        ):
            guard=patch.object(owner,name,**options)
            setattr(self,name,guard.start())
            self.addCleanup(guard.stop)

    def validate(self,action='validate',generation=None,authorities=None):
        return coordinator.load_ordinary_verification_receipt(
            self.environment, action=action, generation=generation or self.generation,
            expected_source_authorities=self.authorities if authorities is None else authorities,
        )

    def test_selects_independently_approved_receipt_not_path_or_current_release_version(self):
        record=self.validate()
        self.assertEqual(record,self.record)
        self.assertNotEqual(record['capture_manifest_sha256'],self.intent['manifest_sha256'])
        self.assertEqual(self.read_user_recovery_file.call_count,2)
        for call in self.read_user_recovery_file.call_args_list:
            selected, mode, gid, cap=call.args
            self.assertEqual(selected.parent,recovery_storage.RELEASE_MAINTENANCE_ROOT.parent/'recovery-verified')
            self.assertEqual(selected.name,self.generation+'.json')
            self.assertEqual((mode,gid),(0o600,recovery_storage.BACKUP_STATE_GID))
            self.assertLessEqual(cap,256*1024)
        self.read_manual_ssd_recovery_intent.assert_called_with(self.environment,action='validate',generation=self.generation)
        self.verify_user_recovery_locks.assert_called_once_with(self.environment)

    def test_wrong_project_generation_channel_source_or_cipher_is_not_a_valid_receipt(self):
        import copy
        baseline=copy.deepcopy(self.record)
        for field in ('wrong-generation','wrong-project','wrong-channel','wrong-source','missing-source',
                      'extra-source','cipher','size','source-size','wrong-format','unsafe-path'):
            self.record=copy.deepcopy(baseline)
            if field=='wrong-generation': self.record['reference']['generation']='hc_20261222T123456Z_'+'7'*16
            elif field=='wrong-project': self.record['reference']['project']='hc-elsewhere'
            elif field=='wrong-channel': self.record['channel']='release'
            elif field=='wrong-source': self.record['reference']['sources'][0]['source_authority']='a'*64
            elif field=='missing-source': self.record['reference']['sources']=[]
            elif field=='extra-source': self.record['reference']['sources'].append(
                    dict(self.record['reference']['sources'][0],source_key='spare'))
            elif field=='cipher': self.record['application_cipher']['sha256']='z'*64
            elif field=='size': self.record['application_cipher']['size']=True
            elif field=='source-size': self.record['reference']['sources'][0]['size']=1<<62
            elif field=='wrong-format': self.record['format']='some-backup-format'
            else: self.record['reference']['sources'][0]['path']='/mnt/foreign'
            with self.subTest(field=field),self.assertRaises(ValueError):
                self.validate()

    def test_legacy_or_forged_receipt_cannot_choose_scope(self):
        data=self.export(self.record)
        for raw in (data[:-1], b' '+data,
                    data[:-2]+b',"channel":"test"}\n', b'[]\n',
                    b'x'*(256*1024 + 1)):
            with self.subTest(length=len(raw)),self.assertRaises(ValueError):
                coordinator.parse_ordinary_verification_receipt(
                    raw,channel='test',project='hc-ordinary',generation=self.generation,
                    expected_source_authorities=self.authorities,
                )
        with self.assertRaises(ValueError): self.validate('backup')
        with self.assertRaises(ValueError): self.validate('restore','../../elsewhere')
        self.read_user_recovery_file.assert_not_called()

    def test_missing_or_changed_local_record_fails_even_for_same_archive_identity(self):
        self.read_user_recovery_file.side_effect=FileNotFoundError('private fixture path')
        with self.assertRaises(ValueError) as error: self.validate()
        self.assertNotIn('private fixture path',str(error.exception))
        good=self.export(self.record)
        self.read_user_recovery_file.side_effect=[good,good.replace(b'373',b'374')]
        with self.assertRaisesRegex(ValueError,'receipt changed'): self.validate()

    def test_original_source_identity_does_not_depend_on_kernel_device_number(self):
        entry={'key':'photos','filesystemUuid':'035e865b-6eaa-4ac7-a2db-5fe3d45b061c',
               'filesystemRoot':'/folder','filesystemType':'ext4','inode':'16346','birthtimeNs':'1423456782123010000',
               'device':'11','source':'/dev/vdd','root':'/external-libraries/photos'}
        identify = lambda item: coordinator.ordinary_external_source_authority(item,qualify_identity=preflight._ext_identity)
        identity=identify(entry)
        self.assertRegex(identity,r'^[a-f0-9]{64}$')
        self.assertEqual(identity,identify(
            dict(entry,device='22',source='/dev/vda')))
        for key,value in [('filesystemUuid','035e865b-6eaa-4ac7-a2db-5fe3d45b061d'),
                          ('filesystemRoot','/other'),('filesystemType','xfs'),
                          ('inode','16347'),('birthtimeNs','1423456782123010001'),('key','archive')]:
            self.assertNotEqual(identity,identify(dict(entry,**{key:value})))
        for key,value in [('filesystemRoot','/../home'),('filesystemType','fuse'),('inode','0'),('inode','-0'),
                          ('birthtimeNs',''),('key','../photos')]:
            with self.subTest(key=key,value=value),self.assertRaises(ValueError):
                identify(dict(entry,**{key:value}))



    def test_source_reference_is_independent_and_existing_receipt_never_overwritten(self):
        import os
        import tempfile
        from restore_storage import EXTERNAL_BYTES_LIMITS

        ref=self.application_ref['sources'][0]
        record={'format':'homecloud-ordinary-source-verification-v1',
                'channel':'test','project':'hc-ordinary','capture_manifest_sha256':'5'*64,
                'ref':ref}
        with tempfile.TemporaryDirectory() as temporary:
            directory=Path(temporary).resolve()
            self.assertEqual(os.listdir(directory),[])
            parsed=coordinator.parse_ordinary_source_receipt(
                self.export(record),channel='test',project='hc-ordinary',source_key='photos',
                generation=ref['generation'],source_authority='c'*64,limits=EXTERNAL_BYTES_LIMITS)
            self.assertEqual(parsed,record)
            coordinator.store_ordinary_source_receipt(directory,parsed)
            saved=directory/(ref['generation']+'.json')
            self.assertEqual(saved.read_bytes(),self.export(record))
            self.assertEqual(saved.stat().st_nlink,1)
            second={**record,'capture_manifest_sha256':'2'*64}
            with self.assertRaises(FileExistsError): coordinator.store_ordinary_source_receipt(directory,second)
            self.assertEqual(saved.read_bytes(),self.export(record))
            for invalid in (
                dict(record,project='foreign-project'),
                dict(record,channel='release'),
                dict(record,ref={**ref,'source_authority':'a'*64}),
                dict(record,ref={**ref,'source_key':'elsewhere'}),
                dict(record,ref={**ref,'generation':'hc_20261222T123456Z_'+'a'*16}),
            ):
                with self.assertRaises(ValueError):
                    coordinator.parse_ordinary_source_receipt(
                        self.export(invalid),channel='test',project='hc-ordinary',source_key='photos',
                        generation=ref['generation'],source_authority='c'*64,limits=EXTERNAL_BYTES_LIMITS)


if __name__=='__main__': unittest.main()
