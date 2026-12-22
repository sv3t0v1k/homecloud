#!/usr/bin/env python3
"""Real private filesystem exchange fixtures; signed physical qualification mocked."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import preflight as p


def bytes_json(value):
    return json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')+b'\n'


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


class Publication(unittest.TestCase):
    def setUp(self):
        self.root=Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.plan_dir=self.root/'replacement-plans'/'archive'
        self.plan_dir.mkdir(parents=True,mode=0o700)
        def identity(n,key=None):
            data={'filesystemUuid':f'00000000-0000-4000-8000-{n:012d}',
                  'filesystemType':'ext4','filesystemRoot':'/','inode':str(201+n),'birthtimeNs':str(10000+n)}
            if key: data['key']=key
            return data
        original=identity(1,'archive')
        self.old=bytes_json({'version':1,'sources':[original,identity(2,'other')],
                             'writers':['archive'],'guestRegistry':identity(3)})
        self.desired=bytes_json({'version':1,'sources':[identity(4,'archive'),identity(2,'other')],
                                 'writers':['archive'],'guestRegistry':identity(3)})
        self.source_sha=sha(bytes_json(original).rstrip(b'\n'))
        self.plan=p.plan_external_recovery_replacement(self.old,self.desired,key='archive',
                expected_old_profile_sha256=sha(self.old),expected_original_source_sha256=self.source_sha)
        self.old_plan={'services':{'backend':{'environment':{'old':'1'},'volumes':[]}}}
        self.new_plan={'services':{'backend':{'environment':{'new':'1'},'volumes':[]}}}
        self.old_overlay=bytes_json(self.old_plan)
        self.new_overlay=bytes_json(self.new_plan)
        self.profile=self.root/'external-libraries.json'
        self.overlay=self.root/'external-libraries.compose.json'
        self.desired_path=self.plan_dir/'desired-profile.json'
        for path,raw in ((self.profile,self.old),(self.overlay,self.old_overlay),
                         (self.desired_path,self.desired),(self.plan_dir/'previous-profile.json',self.old),
                         (self.plan_dir/'previous-overlay.json',self.old_overlay)):
            self.write(path,raw)
        self.old_binding={'path':str(self.overlay),'sha256':sha(self.old_overlay),
            'authority_sha256':sha(bytes_json({'profile_sha256':sha(self.old),
                    'overlay_sha256':sha(self.old_overlay)}).rstrip(b'\n')),
            'backend':self.old_plan['services']['backend'],'payload':self.old_overlay,
            'ssd':{'mode':'on','override_sha256':'5'*64}}
        self.expected_new_binding={**self.old_binding,'sha256':sha(self.new_overlay),
            'authority_sha256':sha(bytes_json({'profile_sha256':sha(self.desired),
                      'overlay_sha256':sha(self.new_overlay)}).rstrip(b'\n')),
            'backend':self.new_plan['services']['backend'],'payload':self.new_overlay}
        self.check=True
        self.fail_phase=None
        self.steps=[]
        self.enterContext(patch.object(p,'_EXT_REPLACEMENT_CONFIG',self.root,create=True))
        self.enterContext(patch.object(p,'_EXT_REPLACEMENT_OWNER',(os.geteuid(),os.getegid()),create=True))
        self.enterContext(patch.object(p,'_ext_open',side_effect=lambda path,**kw:
                                        os.open(path,os.O_NOFOLLOW|os.O_DIRECTORY|os.O_PATH)))
        self.qualify=self.enterContext(patch.object(p,'qualify_external_profile',return_value=self.new_plan))

    def write(self,path,raw):
        path.write_bytes(raw)
        path.chmod(0o600)

    def verify(self):
        if not self.check: raise ValueError('owner fence lost')

    def record(self,phase,evidence):
        self.steps.append((phase,evidence))
        if self.fail_phase==phase: raise ValueError('synthetic crash before journal write')

    def run_publication(self,**changes):
        args={'old_profile':self.old,'desired_profile':self.desired,'old_binding':self.old_binding,
              'plan':self.plan,'expected_original_source_sha256':self.source_sha,'operation':'a'*64,
              'expected_new_binding':self.expected_new_binding,
              'protected_paths':[self.root],'verify_owned_cutover':self.verify,'verify_final_mount':self.verify,
              'record_publication':self.record}
        return p.publish_external_replacement_authority(self.root,**{**args,**changes})

    def test_roll_forward_exact_mixed_state_after_interrupted_journal(self):
        self.fail_phase='PROFILE_PUBLISHED'
        with self.assertRaisesRegex(ValueError,'synthetic crash'):
            self.run_publication()
        self.assertEqual(self.profile.read_bytes(),self.desired)
        self.assertEqual(self.overlay.read_bytes(),self.old_overlay)
        self.fail_phase=None
        result=self.run_publication()
        self.assertEqual(self.overlay.read_bytes(),self.new_overlay)
        self.assertEqual(result['payload'],self.new_overlay)
        self.assertEqual(result['sha256'],sha(self.new_overlay))
        self.assertEqual(result['ssd'],self.old_binding['ssd'])
        self.assertEqual(self.steps[-1][0],'OVERLAY_VERIFIED')
        self.assertEqual(self.run_publication(),result)

    def test_mismatch_refused_without_clobber(self):
        for item,bad in ((self.profile,b'other profile'),(self.overlay,b'other overlay'),
                         (self.plan_dir/'previous-profile.json',b'wrong saved profile'),
                         (self.desired_path,b'unapproved desired')):
            original=item.read_bytes()
            self.write(item,bad)
            with self.subTest(path=item.name),self.assertRaises(ValueError): self.run_publication()
            self.assertEqual(item.read_bytes(),bad)
            self.write(item,original)
        self.check=False
        with self.assertRaises(ValueError): self.run_publication()
        self.assertEqual(self.profile.read_bytes(),self.old)
        self.assertEqual(self.overlay.read_bytes(),self.old_overlay)

    def test_reversed_mixed_pair_refused(self):
        self.write(self.overlay,self.new_overlay)
        with self.assertRaises(ValueError): self.run_publication()
        self.assertEqual(self.profile.read_bytes(),self.old)

    def test_prospective_qualifies_siblings_and_never_uses_old_target(self):
        staging=self.root/'staging'
        staging.mkdir()
        fd=os.open(staging,os.O_RDONLY|os.O_DIRECTORY)
        self.addCleanup(os.close,fd)
        new_source=self.plan['new_source']
        approval={'version':1,'role':'replacement','source_key':'archive','path':str(staging),
                  'source_authority':self.source_sha,'identity':new_source}
        observed=[]
        other={'key':'other','device':'2'}
        before={'key':'archive','device':'1'}
        after={'key':'archive','device':'4'}
        def render(entries):
            return {'services':{'backend':{'volumes':[{'fixed':'mounts'}],'environment':{
                  'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':json.dumps(entries),
                  'HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':'archive','HOMECLOUD_EXTERNAL_LINK_REGISTRY':'registry'}}}}
        old=render([before,other]); new=render([after,other])
        raw=bytes_json(old)
        old_binding={**self.old_binding,'backend':old['services']['backend'],'payload':raw,
                     'sha256':sha(raw),'authority_sha256':sha(bytes_json({'profile_sha256':sha(self.old),
                         'overlay_sha256':sha(raw)}).rstrip(b'\n'))}
        def prove(checked):
            self.assertEqual(checked,fd)
            observed.append('target')
        def derive(profile,payload,protected_paths,*,staged_target):
            self.assertEqual(profile,self.desired_path)
            self.assertEqual(payload,self.desired)
            self.assertEqual(staged_target,('archive',staging))
            observed.append('derive')
            return new
        with patch.object(p,'_ext_read_profile',return_value=self.desired), \
             patch.object(p,'_ext_qualify_external_profile',side_effect=derive,create=True), \
             patch.object(p,'_ext_recovery_mount',return_value=(22,4,'/','ext4','/dev/fixture',False)), \
             patch.object(p,'_ext_mountinfo',return_value=''), \
             patch.object(p,'_ext_recovery_fd_state',return_value=(4,int(new_source['inode']),0,0,0o40700)), \
             patch.object(p,'_ext_recovery_vfs_readonly',return_value=False), \
             patch.object(p,'_ext_observe',return_value=(4,int(new_source['inode']),int(new_source['birthtimeNs']))):
            def run():
                return p.qualify_external_replacement_prospective(self.desired_path,old_profile=self.old,
                    desired_profile=self.desired,old_binding=old_binding,plan=self.plan,
                    expected_original_source_sha256=self.source_sha,approval=approval,target_fd=fd,
                    revalidate_target=prove,protected_paths=[self.root])
            result=run()
            self.assertEqual(result['payload'],bytes_json(new))
            self.assertEqual(observed,['target','derive','target'])
            new=render([after,{**other,'device':'7'}])
            with self.assertRaises(ValueError): run()

    def test_new_binding_changed_from_preflight_refused(self):
        with self.assertRaises(ValueError):
            self.run_publication(expected_new_binding={**self.expected_new_binding,'sha256':'f'*64})
        self.assertEqual(self.profile.read_bytes(),self.old)
        self.assertEqual(self.overlay.read_bytes(),self.old_overlay)

    def test_old_binding_mismatch_refused(self):
        with self.assertRaises(ValueError):
            self.run_publication(old_binding={**self.old_binding,'authority_sha256':'f'*64})
        self.assertEqual(self.profile.read_bytes(),self.old)


if __name__=='__main__': unittest.main()
