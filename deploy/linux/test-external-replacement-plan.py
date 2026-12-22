#!/usr/bin/env python3
"""A replacement plan cannot move the independent registry or other grants."""
from copy import deepcopy
import hashlib
import json
import unittest

import preflight


def fixture_identity(number, *, key=None, fsroot='/'):
    value={'filesystemUuid':f'00000000-0000-4000-8000-{number:012d}',
           'filesystemType':'ext4','filesystemRoot':fsroot,
           'inode':str(201+number),'birthtimeNs':str(10000+number)}
    if key is not None: value['key']=key
    return value


def canonical(value):
    return json.dumps(value,ensure_ascii=True,sort_keys=True,separators=(',',':')).encode('ascii')


class ExternalReplacementPlanTests(unittest.TestCase):
    def setUp(self):
        self.old={'version':1,'sources':[fixture_identity(1,key='archive',fsroot='/documents'),
                                        fixture_identity(2,key='media')],
                  'writers':['archive'],'guestRegistry':fixture_identity(3)}
        self.desired=deepcopy(self.old)
        self.desired['sources'][0]=fixture_identity(4,key='archive')
        self.original=canonical(self.old)
        self.original_hash=hashlib.sha256(self.original).hexdigest()
        self.original_identity=hashlib.sha256(canonical(self.old['sources'][0])).hexdigest()

    def plan(self, *, changed=None, old_hash=None, source_authority=None, key='archive'):
        return preflight.plan_external_recovery_replacement(
            self.original,canonical(self.desired if changed is None else changed),
            key=key,expected_old_profile_sha256=old_hash or self.original_hash,
            expected_original_source_sha256=source_authority or self.original_identity,
        )

    def test_exact_fresh_single_source_change_does_not_require_mounted_original(self):
        plan=self.plan()
        self.assertEqual(plan['source_key'],'archive')
        self.assertEqual(plan['old_profile_sha256'],self.original_hash)
        self.assertEqual(plan['desired_profile_sha256'],hashlib.sha256(canonical(self.desired)).hexdigest())
        self.assertEqual(plan['old_source'],{k:v for k,v in self.old['sources'][0].items() if k!='key'})
        self.assertEqual(plan['new_source'],{k:v for k,v in self.desired['sources'][0].items() if k!='key'})

    def test_still_requires_exact_historical_profile_and_independent_source_proof(self):
        for changed in ({'old_hash':'f'*64},{'source_authority':'e'*64},{'key':'unknown'}):
            with self.subTest(changed=changed),self.assertRaises(ValueError): self.plan(**changed)

    def test_refuses_same_source_reused_volume_extra_library_or_changed_registry_and_writers(self):
        for kind in ('same','same-filesystem','part-of-filesystem','other-source','another-source','writer','registry'):
            desired=deepcopy(self.desired)
            if kind=='same': desired['sources'][0]=self.old['sources'][0]
            if kind=='same-filesystem': desired['sources'][0]['filesystemUuid']=self.old['sources'][0]['filesystemUuid']
            if kind=='part-of-filesystem': desired['sources'][0]['filesystemRoot']='/wrong'
            if kind=='other-source': desired['sources'][1]=fixture_identity(5,key='media')
            if kind=='another-source': desired['sources'].append(fixture_identity(6,key='surprise'))
            if kind=='writer': desired['writers']=['archive','media']
            if kind=='registry': desired['guestRegistry']=fixture_identity(7)
            with self.subTest(kind=kind),self.assertRaises(ValueError): self.plan(changed=desired)


if __name__=='__main__': unittest.main()
