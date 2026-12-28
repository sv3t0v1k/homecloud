#!/usr/bin/env python3
"""V3 reference-only archive/fence contract, no real NAS path access."""
import copy
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

SCRIPTS=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
import recovery_config as config
spec=importlib.util.spec_from_file_location('backup_append_reference',SCRIPTS/'backup-production.py')
backup=importlib.util.module_from_spec(spec);spec.loader.exec_module(backup)
SOURCE={'version':3,'kind':'nfs4-appendonly','key':'nas','server':'10.77.0.1','exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys',
        'rootHandleSha256':'1'*64,'markerHandleSha256':'2'*64,'markerSha256':'3'*64,'stagingHandleSha256':'4'*64,
        'uploadDirectory':'Входящие','uploadHandleSha256':'5'*64}
SOURCE_ID='nfs-append-v1:59d62db698188105022f91a34374633fb17a07a8906bab07497d85139640cdcc'
AUTH='a'*64
RAW=json.dumps([SOURCE],sort_keys=True,separators=(',',':'),ensure_ascii=True)
FENCE={'format':'homecloud-nfs-append-drain-v1','authority_sha256':AUTH,'source_identity':SOURCE_ID,
       'writer_generation':'00b571a9-db2d-42ea-b962-8b7b4abcf187','admission_closed':True,
       'generation_retired':True,'all_children_reaped':True,'unresolved_operations':0}
EVIDENCE={'nfs_authority_sha256':AUTH,'nfs_sources':[],'nfs_append_sources':[
    {'source_key':'nas','source_identity':SOURCE_ID,'contents':'reference-only'}]}
GENERATION='hc_20261222T123456Z_'+'d'*16
PROJECT='hc-ordinary'
def bind(src,target,ro):return {'type':'bind','source':src,'target':target,'read_only':ro,'bind':{'create_host_path':False}}
def binding():
    ipc='/run/homecloud-nfs-append/transport';target='/run/homecloud-nfs-append'
    writer={'image':'${RELEASE_BACKEND_IMAGE}','entrypoint':['/usr/local/bin/node','/app/dist/external-libraries/nfs-append/nfs-append-writer-entry.js'],
            'command':[],'user':'1001:65533','network_mode':'none','read_only':True,'cap_drop':['ALL'],'security_opt':['no-new-privileges:true'],
            'restart':'unless-stopped','platform':'linux/amd64','init':True,'cpus':1.0,'mem_limit':'256m','memswap_limit':'256m','pids_limit':32,
            'healthcheck':{'test':['CMD','/usr/local/bin/node','/app/dist/external-libraries/nfs-append/nfs-append-writer-health.js'],'interval':'5s','timeout':'3s','retries':5},
            'environment':{'HOMECLOUD_NFS_APPEND_WRITER_SOURCES':RAW},
            'volumes':[bind('/mnt/homecloud-external-rw/nas','/external-libraries-rw/nas',False),bind(ipc,target,False)]}
    return {'authority_sha256':AUTH,'backend':{'environment':{'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[]',
       'HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':'','HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES':RAW,'HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_UPLOAD_ENABLED':'1'},
       'volumes':[bind('/mnt/homecloud-external-append-read/nas','/external-libraries-append/nas',True),bind(ipc,target,True)]},
       'append_writer':writer}
def ref():
    return {'format':'homecloud-app-external-references-v3','generation':GENERATION,'project':PROJECT,'sources':[],**copy.deepcopy(EVIDENCE)}
def receipt(reference):
    return json.dumps({'format':'homecloud-ordinary-recovery-verification-v1','channel':'test','capture_manifest_sha256':'3'*64,
                       'application_cipher':{'sha256':'4'*64,'size':373},'reference':reference},
                      sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()+b'\n'

class AppendRecoveryTests(unittest.TestCase):
    def test_metadata_plan_is_reference_only_before_drain(self):
        with patch.object(Path,'stat',side_effect=AssertionError('NAS access')),patch.object(Path,'resolve',side_effect=AssertionError('NAS access')):
            inventory=config.ordinary_ssd_append_reference_inventory(binding())
            self.assertEqual(inventory['reference'],EVIDENCE)
            self.assertEqual(inventory['legacy']['backend']['environment'],{'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[]','HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':''})
            self.assertEqual(inventory['legacy']['backend']['volumes'],[])
            self.assertEqual(inventory['nas_wrapper_paths'],['/mnt/homecloud-external-append-read/nas','/mnt/homecloud-external-rw/nas'])
        # Metadata-only evidence cannot be substituted for an actual drained proof.
        with self.assertRaises(config.ConfigError):config.ordinary_ssd_append_reference_plan(binding(),None)

    def test_capture_pair_remains_reference_only_and_requires_exact_descriptor(self):
        reader_key='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES'
        writer_key='HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES'
        descriptor={'protocol':'append-resumable-v1','sourceIdentity':SOURCE_ID,
                    **{k:SOURCE[k] for k in ('rootHandleSha256','markerHandleSha256','stagingHandleSha256','uploadHandleSha256','markerSha256')}}
        raw=json.dumps([descriptor],sort_keys=True,separators=(',',':'),ensure_ascii=True)
        b=binding();b['backend']['environment'][reader_key]=raw;b['append_writer']['environment'][writer_key]=raw
        with patch.object(Path,'stat',side_effect=AssertionError('NAS access')),patch.object(Path,'resolve',side_effect=AssertionError('NAS access')):
            inventory=config.ordinary_ssd_append_reference_inventory(b)
            self.assertEqual(inventory['reference'],EVIDENCE)
            self.assertEqual(inventory['legacy']['backend']['environment'],{'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[]','HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':''})
            self.assertEqual(config.ordinary_ssd_append_reference_plan(b,FENCE)['reference'],EVIDENCE)
        for role,key in (('backend',reader_key),('append_writer',writer_key)):
            missing=copy.deepcopy(b);del missing[role]['environment'][key]
            with self.assertRaises(config.ConfigError):config.ordinary_ssd_append_reference_inventory(missing)
        for changed in ({**descriptor,'sourceIdentity':'nfs-append-v1:'+'0'*64},{**descriptor,'rootHandleSha256':'0'*64},{**descriptor,'unknown':True},{**descriptor,'protocol':'other'}):
            bad=copy.deepcopy(b);encoded=json.dumps([changed],sort_keys=True,separators=(',',':'),ensure_ascii=True)
            bad['backend']['environment'][reader_key]=encoded;bad['append_writer']['environment'][writer_key]=encoded
            with self.assertRaises(config.ConfigError):config.ordinary_ssd_append_reference_inventory(bad)
        with self.assertRaises(config.ConfigError):config.ordinary_ssd_append_reference_plan(b,{**FENCE,'unresolved_operations':1})
        with self.assertRaises(config.ConfigError):config.ordinary_ssd_external_paths(b)

    def test_retired_root_receipt_must_match_exact_active_handoff(self):
        active={'format':'homecloud-nfs-append-generation-v1','phase':'active','generationId':FENCE['writer_generation'],
                'sourceIdentity':SOURCE_ID,'containerId':'6'*64,'bootId':'00b571a9-db2d-42ea-b962-8b7b4abcf187',
                'startedAt':'2026-12-22T12:34:56Z','authoritySha256':AUTH,'cgroup':'/docker/'+'6'*64}
        retired={**active,'phase':'retired'}
        self.assertEqual(config.ordinary_append_retirement_evidence(active,retired,None,EVIDENCE),{k:FENCE[k] for k in ('writer_generation','authority_sha256','source_identity')})
        for record,current in ((None,None),({**retired,'containerId':'0'*64},None),(retired,active)):
            with self.assertRaises(config.ConfigError):config.ordinary_append_retirement_evidence(active,record,current,EVIDENCE)

    def test_guard_does_not_ignore_other_sources_or_claims(self):
        spec=importlib.util.spec_from_file_location('checkpoint_append_guard',SCRIPTS.parent/'deploy/user/update-db-checkpoint.py')
        mod=importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)
        self.assertIn(b'public.nfs_append_operations',mod._ORDINARY_APPEND_GUARD)
        guard=(SCRIPTS/'recovery-pending.sql').read_bytes()
        self.assertIn(b'public.nfs_append_operations',guard)
        self.assertIn(b"phase NOT IN (''done'',''cancelled'')",guard)
        self.assertIn(b'claim IS NOT NULL',guard)
        self.assertNotIn(b'WHERE source_identity',guard)

    def test_exact_paired_authority_and_drained_fence_are_reference_only(self):
        with patch.object(Path,'stat',side_effect=AssertionError('NAS access')),patch.object(Path,'resolve',side_effect=AssertionError('NAS access')):
            plan=config.ordinary_ssd_append_reference_plan(binding(),FENCE)
            self.assertEqual(plan,{'reference':EVIDENCE,'nas_wrapper_paths':['/mnt/homecloud-external-append-read/nas','/mnt/homecloud-external-rw/nas'],
                                   'ipc_path':'/run/homecloud-nfs-append/transport'})
    def test_missing_stale_or_unresolved_write_fence_refused(self):
        for fence in (None,{**FENCE,'unresolved_operations':1},{**FENCE,'unresolved_operations':False},
                      {**FENCE,'admission_closed':False},{**FENCE,'generation_retired':False},{**FENCE,'all_children_reaped':False},
                      {**FENCE,'authority_sha256':'0'*64},{**FENCE,'source_identity':'other'},{**FENCE,'writer_generation':'x'}):
            with self.subTest(fence=fence),self.assertRaises(config.ConfigError):
                config.ordinary_ssd_append_reference_plan(binding(),fence)
    def test_changed_projection_or_writer_contract_refused(self):
        for role,field,value in (('backend','volumes',[bind('/mnt/homecloud-external-rw/nas','/external-libraries-append/nas',True)]),
                                 ('append_writer','network_mode','bridge'),('append_writer','cap_drop',[]),
                                 ('append_writer','environment',{'HOMECLOUD_NFS_APPEND_WRITER_SOURCES':'[]'})):
            b=binding();b[role][field]=value
            with self.assertRaises(config.ConfigError):config.ordinary_ssd_append_reference_plan(b,FENCE)
        b=binding();b['backend']['volumes'].append(bind('/mnt/homecloud-external-rw/nas/export','/other',False))
        with self.assertRaises(config.ConfigError):config.ordinary_ssd_append_reference_plan(b,FENCE)
    def test_legacy_recovery_entrypoints_refuse_v3_not_treat_as_local_bytes(self):
        for method in (config.ordinary_ssd_external_paths,config.ordinary_ssd_nfs_references,config.ordinary_ssd_external_entries):
            with self.assertRaises(config.ConfigError):method(binding())
    def test_independent_ro_v2_references_preserved_in_v3_archive(self):
        b=binding()
        old={'version':2,'kind':'nfs4-readonly','key':'oldnas','server':'10.77.0.2','exportPath':'/','filesystemRoot':'/',
             'minor':2,'security':'sys','rootHandleSha256':'6'*64,'markerSha256':'7'*64}
        b['backend']['environment']['HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES']=json.dumps([old],sort_keys=True,separators=(',',':'))
        b['backend']['volumes'].append(bind('/mnt/homecloud-external/oldnas','/external-libraries/oldnas',True))
        plan=config.ordinary_ssd_append_reference_plan(b,FENCE)
        evidence=plan['reference']
        self.assertEqual(evidence['nfs_append_sources'],EVIDENCE['nfs_append_sources'])
        self.assertEqual(len(evidence['nfs_sources']),1)
        self.assertEqual(evidence['nfs_sources'][0]['source_key'],'oldnas')
        mixed={**ref(),**evidence}
        out=backup.parse_ordinary_verification_receipt(receipt(mixed),channel='test',project=PROJECT,generation=GENERATION,
              expected_source_authorities={},expected_nfs=evidence)
        self.assertEqual(out['reference'],mixed)
        self.assertEqual(backup.ordinary_nfs_result(mixed)['reference_only_nfs_sources'],1)
        duplicate=copy.deepcopy(mixed);duplicate['nfs_sources'][0]['source_key']='nas'
        with self.assertRaises(ValueError):backup.application_reference_bytes(duplicate)

    def test_v3_application_reference_roundtrip_without_nas_bytes(self):
        reference=ref()
        out=backup.parse_ordinary_verification_receipt(receipt(reference),channel='test',project=PROJECT,generation=GENERATION,
              expected_source_authorities={},expected_nfs=EVIDENCE)
        self.assertEqual(out['reference'],reference)
        self.assertEqual(backup.ordinary_nfs_result(reference),{'reference_only_nfs_sources':0,'nfs_contents_included':False,
                         'reference_only_nfs_append_sources':1,'nfs_append_contents_included':False})
        for change in ({'contents':'copied'},{'source_identity':'nfs-v1:'+'2'*64},{'source_key':'../wrong'}):
            bad=ref();bad['nfs_append_sources'][0].update(change)
            with self.assertRaises(ValueError):backup.application_reference_bytes(bad)
        with self.assertRaises(ValueError):backup.parse_ordinary_verification_receipt(receipt(reference),channel='test',project=PROJECT,
               generation=GENERATION,expected_source_authorities={},expected_nfs=None)

if __name__=='__main__':unittest.main()
