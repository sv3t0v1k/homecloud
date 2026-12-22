import os
from pathlib import Path
import runpy
import unittest
from unittest import mock

host = runpy.run_path(str(Path(__file__).with_name('replacement-native-host.py')))
guest = runpy.run_path(str(Path(__file__).with_name('guest.py')))
nonce='0123456789ab'
candidate = {'channel':'test','tag':'test-'+'1'*40,'commit':'1'*40,'manifest':'2'*64}
env={'GITHUB_ACTIONS':'true','CI_RUNNER_KIND':'github-hosted','RUNNER_OS':'Linux','RUNNER_ARCH':'X64',
     'GITHUB_EVENT_NAME':'workflow_dispatch','GITHUB_REPOSITORY':'sv3t0v1k/homecloud',
     'GITHUB_REF':'refs/heads/main','GITHUB_REF_PROTECTED':'true','GITHUB_ACTOR':'sv3t0v1k',
     'GITHUB_TRIGGERING_ACTOR':'sv3t0v1k','HC_REPLACEMENT_CHANNEL':'test'}


class Contract(unittest.TestCase):
    def test_candidate_pin_absent_never_provisions(self):
        with (mock.patch('subprocess.Popen') as vm,
              mock.patch.dict(host['APPROVED'],{'test':None,'release':None})):
            with self.assertRaisesRegex(ValueError,'not pinned'):
                host['authorize'](env,'test')
            with self.assertRaisesRegex(ValueError,'not pinned'):
                with mock.patch.dict(os.environ,env,clear=True):
                    host['main']('test')
            vm.assert_not_called()
        for change in ({'GITHUB_TRIGGERING_ACTOR':'other'}, {'GITHUB_REF':'refs/heads/test'},
                       {'CI_RUNNER_KIND':'self-hosted'}, {'GITHUB_EVENT_NAME':'pull_request'}):
            with self.assertRaises(ValueError):
                host['authorize']({**env,**change},'test')
        self.assertEqual(host['pin']('test',approved={'test':candidate}),candidate)
        with self.assertRaises(ValueError):
            host['pin']('release',approved={'release':candidate})

    def test_proof_bound_both_boots_and_repeat(self):
        import json
        e={'phase':'CAPTURE_VERIFIED','fixture_id':nonce,'manifest_sha256':candidate['manifest'],'channel':'test'}
        self.assertEqual(host['accept'](json.dumps(e),nonce,candidate,'capture'),e)
        b={**e,'phase':'REPLACEMENT_API_VERIFIED','files':2,'registry_markers':3,'repeat_terminal':True,'interrupted_roll_forward':True}
        self.assertEqual(host['accept'](json.dumps(b),nonce,candidate,'replace'),b)
        for change in ({'phase':'CAPTURE_VERIFIED'}, {'manifest_sha256':'5'*64}, {'repeat_terminal':False},
                       {'registry_markers':1}, {'password':'never permitted'}):
            with self.assertRaises(ValueError):
                host['accept'](json.dumps({**b,**change}),nonce,candidate,'replace')

    def test_dedicated_install_mode_disallows_normal_source_selection(self):
        p={'id':nonce,'host':'hc-ui-update-'+nonce,'mode':guest['REPLACEMENT_MODE'],'ssd':True,
           'source':candidate['commit'],'target':candidate['commit'],'disks':{
             'db':'00000000-0000-4000-8000-000000000001','storage':'00000000-0000-4000-8000-000000000002',
             'upload':'00000000-0000-4000-8000-000000000003'}}
        guest['validate_plan'](p)
        with self.assertRaisesRegex(ValueError,'dedicated'):
            guest['install_source'](p,candidate['manifest'])
        with self.assertRaises(ValueError):
            guest['validate_plan']({**p,'target':'0'*40})


if __name__ == '__main__':
    unittest.main()
