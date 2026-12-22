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

    def test_capture_admission_consumes_exact_stock_cli_receipt(self):
        import contextlib
        import io
        import json
        root=Path(__file__).resolve().parents[3]
        stock=runpy.run_path(str(root/'deploy/user/update-worker.py'))
        capture=runpy.run_path(str(Path(__file__).with_name('replacement-first-boot.py')))
        receipt=dict(channel='test',manifest_sha256=candidate['manifest'],ssd_mode='on',
                     external_profile=False,deployment_commit=candidate['commit'],
                     installed_commit=candidate['commit'],project='fixture')
        output=io.StringIO()
        with contextlib.redirect_stdout(output), mock.patch.dict(
                stock['main'].__globals__,{'recovery_admission':lambda _:receipt}):
            stock['main'](['recovery-admission'],object())
        exact=output.getvalue().strip()
        self.assertEqual(exact.splitlines()[1], 'RECOVERY_IDENTITY_PREFLIGHT_PASS')
        p={'source':candidate['commit']}
        def parse(stdout):
            with mock.patch.dict(capture['admission'].__globals__,{'worker':lambda _:stdout}):
                return capture['admission'](p,'test',candidate['manifest'],False)
        self.assertEqual(parse(exact),receipt)
        row=exact.splitlines()[0]
        wrong_scope=json.dumps({**receipt,'external_profile':True},sort_keys=True)
        duplicate=row.replace('"channel": "test"', '"channel": "release", "channel": "test"',1)
        self.assertNotEqual(duplicate,row)
        for stdout in (row, row+'\nWRONG_MARKER', exact+'\nunexpected',
                       wrong_scope+'\nRECOVERY_IDENTITY_PREFLIGHT_PASS',
                       duplicate+'\nRECOVERY_IDENTITY_PREFLIGHT_PASS'):
            with self.subTest(case=stdout), self.assertRaises((ValueError,RuntimeError)):
                parse(stdout)

    def test_capture_stop_rejects_unregistered_stage_text(self):
        import json
        with self.assertRaisesRegex(ValueError,'capture: CAPTURE_BACKUP_APP$'):
            host['accept'](json.dumps({'phase':'STOP','stage':'CAPTURE_BACKUP_APP'}),nonce,candidate,'capture')
        with self.assertRaisesRegex(ValueError,'^invalid disposable capture refusal stage$'):
            host['accept'](json.dumps({'phase':'STOP','stage':'NOT_A_CAPTURE_CODE'}),nonce,candidate,'capture')

    def test_capture_admission_refusal_does_not_mount_any_disk(self):
        capture=runpy.run_path(str(Path(__file__).with_name('replacement-first-boot.py')))
        stages=[]
        mount=mock.Mock()
        with mock.patch.dict(capture['prepare_first_boot'].__globals__,{
                'guard':lambda *args:{},
                'admission':mock.Mock(side_effect=RuntimeError('synthetic admission refusal')),
                'mount_fresh':mount}):
            with self.assertRaises(RuntimeError):
                capture['prepare_first_boot']({'source':candidate['commit']},
                    signed_channel='test',signed_manifest=candidate['manifest'],
                    admin_password='synthetic only',disk_uuids={},progress=stages.append)
        self.assertEqual(stages,['CAPTURE_GUARD','CAPTURE_INITIAL_ADMISSION'])
        mount.assert_not_called()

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
        captured={**e,'same_source_restore':True,'native_move_smoke':True}
        self.assertEqual(host['accept'](json.dumps(captured),nonce,candidate,'capture'),captured)
        for incomplete in (e, {**e,'same_source_restore':True},
                           {**captured,'native_move_smoke':False}, {**captured,'native_move_smoke':1}):
            with self.assertRaises(ValueError):
                host['accept'](json.dumps(incomplete),nonce,candidate,'capture')
        interrupted={**e,'phase':'REPLACEMENT_MIXED_FENCED','mixed_profile_overlay':True,'inhibitor_retained':True}
        self.assertEqual(host['accept'](json.dumps(interrupted),nonce,candidate,'replace'),interrupted)
        with self.assertRaises(ValueError):
            host['accept'](json.dumps({**interrupted,'mixed_profile_overlay':False}),nonce,candidate,'replace')
        b={**e,'phase':'REPLACEMENT_API_VERIFIED','files':2,'registry_markers':3,'repeat_terminal':True,
           'interrupted_roll_forward':True,'cold_boot_verified':True}
        self.assertEqual(host['accept'](json.dumps(b),nonce,candidate,'resume'),b)
        for change in ({'phase':'CAPTURE_VERIFIED'}, {'manifest_sha256':'5'*64}, {'repeat_terminal':False},
                       {'registry_markers':1}, {'password':'never permitted'}):
            with self.assertRaises(ValueError):
                host['accept'](json.dumps({**b,**change}),nonce,candidate,'resume')

    def test_all_changed_product_hashes_gate_native_run(self):
        required={'deploy/user/update-backup.py','deploy/user/update-db-checkpoint.py','scripts/restore.sh',
                  'scripts/restore_maintenance.py'}
        self.assertEqual(len(host['SIGNED_PRODUCT_FILES']),12)
        self.assertTrue(required.issubset(host['SIGNED_PRODUCT_FILES']))
        # Test only the CLI proof predicate; bootstrap signature checks remain
        # independently exercised by the stock signed bootstrap test suite.
        import json
        with mock.patch('subprocess.run') as child:
            host['verify_signed_candidate'](candidate)
        argv=child.call_args.args[0]
        self.assertEqual(len(argv),10)
        hashes=json.loads(argv[-1])
        self.assertEqual(set(hashes),set(host['SIGNED_PRODUCT_FILES']))
        proof={**candidate,'source_files':hashes,'manifest_sha256':candidate['manifest']}
        observed={'tag':candidate['tag'],'manifestSha256':candidate['manifest']}
        trusted={'trusted_test_public_key':lambda:b'synthetic only',
                 'catalogue_entry':lambda **_:observed,
                 'CATALOG_BASE':'fixture-only:', 'real_fetch':lambda _:b'local fixture',
                 'verify_test_lock':lambda *args:(proof,{})}
        import sys
        with mock.patch('runpy.run_path',return_value=trusted),mock.patch.object(sys,'argv',argv[3:]):
            exec(compile(argv[3],'signed-replacement-native-proof','exec'),{})
            for name in sorted(hashes):
                proof['source_files']={**hashes,name:'0'*64}
                with self.subTest(name=name), self.assertRaises(SystemExit):
                    exec(compile(argv[3],'signed-replacement-native-proof','exec'),{})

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
